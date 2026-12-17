-- main is a new online copy of the verified v1 predecessor.
-- rescue contains the read-only v2 snapshot's exported reading records.
CREATE TEMP TABLE decisions (id INTEGER PRIMARY KEY,reason TEXT);
INSERT INTO decisions
SELECT a.id,
       CASE
         WHEN d.id IS NULL THEN 'added_since_upgrade'
         WHEN a.deleted_at IS NOT NULL OR d.deleted_at IS NOT NULL THEN 'soft_deleted'
         WHEN a.source_rev<>1 THEN 'source_revised'
         WHEN a.library_root_id<>d.library_root_id OR a.root_path<>r.path THEN 'root_changed'
         WHEN a.abs_path_key<>d.abs_path_key OR a.rel_path_key<>d.rel_path_key THEN 'path_changed'
         WHEN a.size_bytes<>d.size_bytes OR a.mtime_ms<>d.mtime_ms THEN 'file_changed'
         ELSE NULL
       END
FROM rescue.documents a
LEFT JOIN main.documents d ON d.id=a.id
LEFT JOIN main.library_roots r ON r.id=d.library_root_id;
INSERT INTO decisions
SELECT d.id,'removed_since_upgrade' FROM main.documents d
WHERE NOT EXISTS(SELECT 1 FROM rescue.documents a WHERE a.id=d.id);

CREATE TEMP VIEW matched AS SELECT id FROM decisions WHERE reason IS NULL;
CREATE TEMP TABLE eligible_progress AS
SELECT p.* FROM rescue.reading_progress p JOIN matched m ON m.id=p.document_id
LEFT JOIN main.reading_progress old ON old.document_id=p.document_id
WHERE julianday(CASE WHEN old.updated_at GLOB '????-??-??*' THEN old.updated_at END) IS NULL
   OR (p.updated_at GLOB '????-??-??*' AND julianday(p.updated_at)>=julianday(old.updated_at));
CREATE TEMP TABLE eligible_history AS
SELECT a.id,a.last_opened_at FROM rescue.documents a JOIN matched m ON m.id=a.id
JOIN main.documents d ON d.id=a.id
WHERE a.last_opened_at IS NOT NULL
  AND (julianday(CASE WHEN d.last_opened_at GLOB '????-??-??*' THEN d.last_opened_at END) IS NULL
       OR (a.last_opened_at GLOB '????-??-??*' AND julianday(a.last_opened_at)>=julianday(d.last_opened_at)))
-- A v1 system clock was ahead. Only a strictly newer, already eligible
-- progress record can prove a later read with a corrected UTC history.
-- Compare against the original progress before replacing the rollback copy.
UNION ALL
SELECT a.id,a.last_opened_at FROM eligible_progress p
JOIN main.reading_progress old ON old.document_id=p.document_id
JOIN rescue.documents a ON a.id=p.document_id
JOIN main.documents d ON d.id=a.id
WHERE d.last_opened_at GLOB '????-??-??*' AND julianday(d.last_opened_at)>julianday('now')
  AND old.updated_at GLOB '????-??-??*' AND julianday(old.updated_at)>julianday('now')
  AND a.last_opened_at GLOB '????-??-??*' AND julianday(a.last_opened_at)<=julianday('now')
  AND julianday(p.updated_at)>julianday(old.updated_at)
  AND julianday(p.updated_at)>julianday(d.last_opened_at);
INSERT OR REPLACE INTO main.reading_progress SELECT * FROM eligible_progress;
UPDATE main.documents AS d SET last_opened_at=a.last_opened_at
FROM eligible_history a WHERE d.id=a.id;

-- For matched documents also honor bookmark removals. Preserve IDs whenever
-- possible. A v2 bookmark might have reused an ID held by an unmatched v1 book.
DELETE FROM main.bookmarks WHERE document_id IN (SELECT id FROM matched);
CREATE TEMP VIEW imported AS SELECT b.* FROM rescue.bookmarks b JOIN matched m ON m.id=b.document_id;
CREATE TEMP TABLE conflicts (id INTEGER PRIMARY KEY);
INSERT INTO conflicts SELECT b.id FROM imported b JOIN main.bookmarks old ON old.id=b.id;
INSERT INTO main.bookmarks SELECT * FROM imported WHERE id NOT IN (SELECT id FROM conflicts);
INSERT INTO main.bookmarks(document_id,page_no,title,note,color,created_at,updated_at)
SELECT document_id,page_no,title,note,color,created_at,updated_at FROM imported
WHERE id IN (SELECT id FROM conflicts) ORDER BY id;

-- Match the live catalog's handling of surrounding spaces but retain
-- the original bytes. Only a matched document can become active.
CREATE TEMP TABLE eligible_settings AS
SELECT s.* FROM rescue.app_settings s
WHERE s.key<>'reader.lastDocumentId' OR EXISTS(SELECT 1 FROM matched WHERE CAST(id AS TEXT)=trim(s.value));
DELETE FROM main.app_settings WHERE key='reader.lastDocumentId';
INSERT OR REPLACE INTO main.app_settings SELECT * FROM eligible_settings;
