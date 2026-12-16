-- v1.3. db::run_migrations holds a write reservation and verifies a v1 online backup.
-- The only pointer visible to search is documents.active_gen. A worker owns a
-- candidate through a unique token shared with the durable queue, never a doc id alone.
ALTER TABLE documents ADD COLUMN source_rev INTEGER NOT NULL DEFAULT 1;
ALTER TABLE documents ADD COLUMN file_identity TEXT;
ALTER TABLE documents ADD COLUMN active_gen INTEGER;

-- Allow the offline rollback tool to reject a backup from another library.
-- Fresh databases have no v1 predecessor and leave this table empty.
CREATE TABLE migration_origin (
  prior_version INTEGER PRIMARY KEY,
  sha256 TEXT NOT NULL CHECK(length(sha256)=64)
);

CREATE TABLE document_sequence (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  last_id INTEGER NOT NULL
);
INSERT INTO document_sequence SELECT 1, COALESCE(MAX(id),0) FROM documents;
CREATE TRIGGER remember_document_id AFTER INSERT ON documents
BEGIN
  UPDATE document_sequence SET last_id=MAX(last_id,NEW.id);
END;

CREATE TABLE index_generations (
  generation INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_rev INTEGER NOT NULL,
  owner TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16)))),
  state TEXT NOT NULL CHECK(state IN ('building','published','retired')),
  processed_pages INTEGER NOT NULL DEFAULT 0 CHECK(processed_pages >= 0),
  indexed_pages INTEGER NOT NULL DEFAULT 0 CHECK(indexed_pages BETWEEN 0 AND processed_pages),
  total_pages INTEGER CHECK(total_pages >= processed_pages),
  UNIQUE(document_id,generation)
);
CREATE INDEX idx_generations_retired ON index_generations(generation) WHERE state='retired';
CREATE UNIQUE INDEX idx_generations_building ON index_generations(document_id) WHERE state='building';

-- Materialize the FTS rowids once. Equal totals alone cannot detect swapped or orphan rowids.
CREATE TEMP TABLE old_fts (id INTEGER PRIMARY KEY);
INSERT INTO old_fts SELECT rowid FROM page_fts;
CREATE TEMP TABLE old_state (
  document_id INTEGER PRIMARY KEY,
  good_rows INTEGER NOT NULL,
  complete INTEGER NOT NULL
);
INSERT INTO old_state
SELECT d.id, COUNT(f.id),
       d.deleted_at IS NULL AND COALESCE(d.page_count,0) > 0 AND
       NOT EXISTS (SELECT 1 FROM indexing_jobs j
                   WHERE j.document_id=d.id AND j.state IN ('queued','running'))
       AND (
         -- v1 omitted blank pages and did not mark per-page completion. A gap can
         -- also be a crashed batch. Recheck ambiguous books without publishing a prefix.
         (d.text_state='indexed' AND COUNT(p.id)=d.page_count AND COUNT(f.id)=d.page_count
          AND MIN(p.page_no)=1 AND MAX(p.page_no)=d.page_count)
         OR (d.text_state='no_text' AND COUNT(p.id)=0)
       )
FROM documents d LEFT JOIN page_text p ON p.document_id=d.id
LEFT JOIN old_fts f ON f.id=p.id GROUP BY d.id;

-- Record the discrepancies before discarding unpaired derived data. The complete
-- original (including any unpaired text) remains in the independently verified backup.
CREATE TABLE migration_repairs (
  row_id INTEGER NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(row_id,reason)
);
INSERT INTO migration_repairs
SELECT p.id,'missing_fts' FROM page_text p LEFT JOIN old_fts f ON f.id=p.id WHERE f.id IS NULL;
INSERT INTO migration_repairs
SELECT f.id,'missing_text' FROM old_fts f LEFT JOIN page_text p ON p.id=f.id WHERE p.id IS NULL;
INSERT INTO migration_repairs
SELECT p.id,'missing_doc' FROM page_text p LEFT JOIN documents d ON d.id=p.document_id WHERE d.id IS NULL;
DELETE FROM page_fts WHERE rowid IN
  (SELECT row_id FROM migration_repairs WHERE reason IN ('missing_text','missing_doc'));

INSERT INTO index_generations(document_id,source_rev,state,processed_pages,indexed_pages,total_pages)
SELECT d.id,d.source_rev,CASE WHEN s.complete THEN 'published' ELSE 'retired' END,
       CASE WHEN s.complete THEN d.page_count ELSE s.good_rows END,s.good_rows,
       CASE WHEN s.complete THEN d.page_count ELSE NULL END
FROM documents d JOIN old_state s ON s.document_id=d.id
WHERE s.good_rows>0 OR s.complete;
UPDATE documents SET active_gen=(
  SELECT generation FROM index_generations g
  WHERE g.document_id=documents.id AND g.state='published'
);

DROP INDEX idx_page_text_doc;
ALTER TABLE page_text RENAME TO page_text_v1;
CREATE TABLE page_text (
  id INTEGER PRIMARY KEY,
  document_id INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  page_no INTEGER NOT NULL,
  raw_text TEXT NOT NULL,
  char_count INTEGER NOT NULL,
  UNIQUE(document_id,generation,page_no),
  FOREIGN KEY(document_id,generation)
    REFERENCES index_generations(document_id,generation) ON DELETE CASCADE
);
INSERT INTO page_text (id,document_id,generation,page_no,raw_text,char_count)
SELECT p.id,p.document_id,g.generation,p.page_no,p.raw_text,p.char_count
FROM page_text_v1 p JOIN index_generations g ON g.document_id=p.document_id
JOIN old_fts f ON f.id=p.id;
DROP TABLE page_text_v1;
DROP TABLE old_fts;
CREATE INDEX idx_page_text_doc ON page_text(document_id);
CREATE INDEX idx_page_text_match ON page_text(id,document_id,generation,page_no);
CREATE INDEX idx_docs_catalog ON documents(library_root_id,rel_path) WHERE deleted_at IS NULL;
DROP INDEX idx_documents_name;
CREATE INDEX idx_documents_name ON documents(file_name COLLATE NOCASE) WHERE deleted_at IS NULL;
CREATE INDEX idx_docs_root_name ON documents(library_root_id,file_name COLLATE NOCASE) WHERE deleted_at IS NULL;
CREATE INDEX idx_docs_recent ON documents(COALESCE(last_opened_at,created_at) DESC,id DESC)
  WHERE deleted_at IS NULL;
-- A legacy value can be a special SQLite date literal such as 'now'. Never
-- pass it through a non-deterministic date function in an expression index.
CREATE INDEX idx_docs_last_read ON documents(
  julianday(CASE WHEN last_opened_at GLOB '????-??-??*' THEN last_opened_at END) DESC,id DESC)
  WHERE deleted_at IS NULL AND last_opened_at IS NOT NULL;
CREATE TRIGGER page_text_cleanup BEFORE DELETE ON page_text
BEGIN
  DELETE FROM page_fts WHERE rowid=OLD.id;
END;

-- Rebuild the v1 queue with monotonic job ids. Duplicate live rows collapse into
-- one queued repair at their best priority, while the old terminal rows are kept.
ALTER TABLE indexing_jobs RENAME TO indexing_jobs_v1;
CREATE TABLE indexing_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id INTEGER REFERENCES documents(id) ON DELETE CASCADE,
  source_rev INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('meta','text','reindex')),
  priority INTEGER NOT NULL DEFAULT 10,
  state TEXT NOT NULL CHECK(state IN ('queued','running','done','failed','canceled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  ready_at_ms INTEGER NOT NULL DEFAULT 0,
  owner TEXT UNIQUE,
  error_code TEXT, error_msg TEXT,
  enqueued_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
  CHECK(state <> 'running' OR owner IS NOT NULL)
);
INSERT INTO indexing_jobs(id,document_id,source_rev,kind,priority,state,attempts,error_code,
                          error_msg,enqueued_at,started_at,finished_at)
SELECT j.id,d.id,1,j.kind,j.priority,
       CASE WHEN j.state IN ('queued','running') THEN 'canceled' ELSE j.state END,
       j.attempts,j.error_code,j.error_msg,j.enqueued_at,j.started_at,j.finished_at
FROM indexing_jobs_v1 j LEFT JOIN documents d ON d.id=j.document_id;

INSERT INTO indexing_jobs(document_id,source_rev,kind,priority,state,enqueued_at)
SELECT d.id,d.source_rev,'reindex',COALESCE(MIN(j.priority),10),'queued',
       strftime('%Y-%m-%dT%H:%M:%fZ','now')
FROM documents d LEFT JOIN indexing_jobs_v1 j ON j.document_id=d.id AND j.state IN ('queued','running')
WHERE d.deleted_at IS NULL AND (j.id IS NOT NULL OR d.text_state IN ('pending','indexing')
      OR (d.active_gen IS NULL AND d.text_state IN ('indexed','no_text')))
GROUP BY d.id;
UPDATE documents SET text_state='pending'
WHERE id IN (SELECT document_id FROM indexing_jobs WHERE state='queued');
DROP TABLE indexing_jobs_v1;
DROP TABLE old_state;

CREATE UNIQUE INDEX idx_jobs_live ON indexing_jobs(document_id,source_rev)
  WHERE state IN ('queued','running');
CREATE INDEX idx_jobs_state ON indexing_jobs(state,priority,id);
CREATE INDEX idx_jobs_document ON indexing_jobs(document_id);
-- A job may wait in the queue for days. Capture all source fields when the
-- scanner commits, without permanently duplicating paths for finished jobs.
CREATE VIEW live_sources AS
  SELECT d.id AS document_id,d.source_rev,d.library_root_id AS root_id,
         r.path AS root_path,d.abs_path,d.size_bytes,d.mtime_ms,d.file_identity
  FROM documents d JOIN library_roots r ON r.id=d.library_root_id
  WHERE d.deleted_at IS NULL;
CREATE TABLE job_sources (
  job_id INTEGER PRIMARY KEY REFERENCES indexing_jobs(id) ON DELETE CASCADE,
  root_id INTEGER NOT NULL,root_path TEXT NOT NULL,abs_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,mtime_ms INTEGER NOT NULL,file_identity TEXT
);
INSERT INTO job_sources
  SELECT j.id,s.root_id,s.root_path,s.abs_path,s.size_bytes,s.mtime_ms,s.file_identity
  FROM indexing_jobs j JOIN live_sources s ON s.document_id=j.document_id
  WHERE j.state='queued';
CREATE TRIGGER capture_job_source AFTER INSERT ON indexing_jobs WHEN NEW.state='queued'
BEGIN
  INSERT INTO job_sources
    SELECT NEW.id,root_id,root_path,abs_path,size_bytes,mtime_ms,file_identity
    FROM live_sources WHERE document_id=NEW.document_id AND source_rev=NEW.source_rev;
END;
-- A retry is still the same job. Only the final state produces an event, even
-- for a running job canceled by a watcher or deleted by a cascade.
CREATE TABLE job_events (
  job_id INTEGER PRIMARY KEY,document_id INTEGER NOT NULL,state TEXT NOT NULL,
  error_code TEXT,error_msg TEXT
);
CREATE TRIGGER finish_job AFTER UPDATE OF state ON indexing_jobs
WHEN OLD.state IN ('queued','running') AND NEW.state IN ('done','failed','canceled')
BEGIN
  DELETE FROM job_sources WHERE job_id=NEW.id;
  INSERT INTO job_events VALUES(NEW.id,NEW.document_id,NEW.state,NEW.error_code,NEW.error_msg);
END;
CREATE TRIGGER drop_live_job BEFORE DELETE ON indexing_jobs
WHEN OLD.state IN ('queued','running') AND OLD.document_id IS NOT NULL
BEGIN
  INSERT INTO job_events VALUES(OLD.id,OLD.document_id,'canceled',NULL,NULL);
END;

CREATE TABLE search_revision (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL
);
INSERT INTO search_revision VALUES(1,1);

CREATE TRIGGER guard_active_gen BEFORE UPDATE OF active_gen,source_rev,deleted_at ON documents
WHEN NEW.active_gen IS NOT NULL AND (NEW.deleted_at IS NOT NULL OR NOT EXISTS (
  SELECT 1 FROM index_generations g WHERE g.generation=NEW.active_gen
  AND g.document_id=NEW.id AND g.source_rev=NEW.source_rev AND g.state='published'
))
BEGIN
  SELECT RAISE(ABORT,'invalid active generation');
END;
CREATE TRIGGER revoke_source AFTER UPDATE OF source_rev ON documents
WHEN NEW.source_rev<>OLD.source_rev
BEGIN
  UPDATE indexing_jobs SET state='canceled',owner=NULL,finished_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
    WHERE document_id=NEW.id AND source_rev<>NEW.source_rev AND state IN ('queued','running');
  UPDATE index_generations SET state='retired' WHERE document_id=NEW.id AND source_rev<>NEW.source_rev;
END;
CREATE TRIGGER revision_on_publish AFTER UPDATE OF active_gen ON documents
WHEN NEW.active_gen IS NOT OLD.active_gen
BEGIN
  UPDATE search_revision SET version=version+1;
END;
CREATE TRIGGER revision_on_delete AFTER DELETE ON documents WHEN OLD.active_gen IS NOT NULL
BEGIN
  UPDATE search_revision SET version=version+1;
END;
CREATE TRIGGER drop_removed_resume AFTER DELETE ON documents
BEGIN
  DELETE FROM app_settings WHERE key='reader.lastDocumentId' AND value=CAST(OLD.id AS TEXT);
END;
