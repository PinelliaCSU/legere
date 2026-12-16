-- A delayed IPC command must not be able to edit or delete another record
-- after a root or bookmark is removed. Keep the existing v1 ids and all FKs.
CREATE TABLE record_sequences (
  kind TEXT PRIMARY KEY CHECK(kind IN ('root','bookmark')),
  last_id INTEGER NOT NULL CHECK(last_id >= 0)
) WITHOUT ROWID;
INSERT INTO record_sequences VALUES
  ('root',MAX(0,COALESCE((SELECT MAX(id) FROM library_roots),0))),
  ('bookmark',MAX(0,COALESCE((SELECT MAX(id) FROM bookmarks),0)));

CREATE TRIGGER remember_root_id AFTER INSERT ON library_roots
BEGIN
  UPDATE record_sequences SET last_id=MAX(last_id,NEW.id) WHERE kind='root';
END;
CREATE TRIGGER remember_bookmark_id AFTER INSERT ON bookmarks
BEGIN
  UPDATE record_sequences SET last_id=MAX(last_id,NEW.id) WHERE kind='bookmark';
END;

-- v1 could leave reader.lastDocumentId behind when its last book was deleted.
-- Do not rewrite a setting during migration or let a large stale number move
-- the allocator close to integer overflow. Skip just that id when we reach it.
ALTER TABLE document_sequence ADD COLUMN reserved_resume_id INTEGER;
UPDATE document_sequence SET reserved_resume_id=(
  SELECT CAST(value AS INTEGER) FROM app_settings
   WHERE key='reader.lastDocumentId' AND CAST(value AS INTEGER)>last_id
     AND trim(value)=CAST(CAST(value AS INTEGER) AS TEXT)
);

-- Compare v1 timestamps with whole seconds and v1.3 fractional seconds as
-- instants. For example, "...00Z" sorts after "...00.950Z" as plain text.
DROP INDEX IF EXISTS idx_docs_recent;
CREATE INDEX idx_docs_recent ON documents(
    julianday(CASE WHEN COALESCE(last_opened_at,created_at) GLOB '????-??-??*'
                   THEN COALESCE(last_opened_at,created_at) END) DESC,id DESC)
    WHERE deleted_at IS NULL;
-- Earlier v2 snapshots could have the original unguarded expression.
DROP INDEX IF EXISTS idx_docs_last_read;
CREATE INDEX idx_docs_last_read ON documents(
    julianday(CASE WHEN last_opened_at GLOB '????-??-??*' THEN last_opened_at END) DESC,id DESC)
    WHERE deleted_at IS NULL AND last_opened_at IS NOT NULL;
