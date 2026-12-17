//! Build v1 databases from the shipped, immutable migration. No user library is opened.
use std::path::{Path, PathBuf};

use rusqlite::Connection;

use super::{apply_pragmas, Db};

pub(super) fn legacy(tag: &str) -> (Connection, PathBuf) {
    let path = super::tests::temp_db_path(tag);
    let c = Connection::open(&path).unwrap();
    apply_pragmas(&c).unwrap();
    c.execute_batch(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
         INSERT INTO schema_migrations VALUES(1,'001_init','2025-01-01');"
    ).unwrap();
    c.execute_batch(include_str!("../../migrations/001_init.sql"))
        .unwrap();
    c.execute_batch(
        "INSERT INTO library_roots(id,path,display_name,created_at) VALUES
            (1,'one','First','a'),(2,'two','Second','b');
         INSERT INTO documents(id,library_root_id,rel_path,rel_path_key,abs_path,abs_path_key,
                               file_name,size_bytes,mtime_ms,page_count,meta_state,text_state,
                               last_opened_at,deleted_at,created_at,updated_at) VALUES
            (1,1,'a.pdf','a.pdf','one/a.pdf','one/a.pdf','a.pdf',10,500,2,'ok','indexed','2024-02-03T00:00:00.235Z',NULL,'a','b'),
            (2,2,'a.pdf','a.pdf','two/a.pdf','two/a.pdf','a.pdf',10,580,1,'ok','indexed','2024-02-04T00:00:00Z',NULL,'a','b'),
            (3,1,'gone','gone','one/gone','one/gone','gone',10,500,1,'ok','indexed',NULL,'b','a','b'),
            (4,1,'scan','scan','one/scan','one/scan','scan',10,500,12,'ok','no_text','c',NULL,'a','b'),
            (5,2,'bad','bad','two/bad','two/bad','bad',10,500,NULL,'failed','failed',NULL,NULL,'a','b');
         UPDATE documents SET index_error_code='E_PDF_CORRUPT',index_error_msg='legacy' WHERE id=5;
         INSERT INTO bookmarks VALUES(19,1,2,'title','note','green','u','v'),(20,2,1,'书签',NULL,NULL,'a','b');
         INSERT INTO reading_progress VALUES(1,2,0.65,1.75,'single','u'),(2,1,0.5,1.25,'continuous','v');
         INSERT INTO app_settings VALUES('ui.theme','\"paper\"','w'),('custom','[1,2,3]','x');
         INSERT INTO page_text VALUES(901,1,1,'first',5),(950,1,2,'second',6),(42,2,1,'other',5),(78,3,1,'gone',4);
         INSERT INTO page_fts(rowid,seg_text) SELECT id,raw_text FROM page_text;"
    ).unwrap();
    (c, path)
}

fn value(c: &Connection, sql: &str) -> i64 {
    c.query_row(sql, [], |r| r.get(0)).unwrap()
}

fn check_unchanged(c: &Connection, old: &Path) {
    c.execute("ATTACH DATABASE ?1 AS baseline", [old.to_str().unwrap()])
        .unwrap();
    for (table, cols) in [
        ("reading_progress", "*"),
        ("bookmarks", "*"),
        ("app_settings", "*"),
        ("library_roots", "*"),
        ("documents", "id,library_root_id,rel_path,rel_path_key,abs_path,abs_path_key,
                     file_name,size_bytes,mtime_ms,page_count,last_opened_at,deleted_at,created_at,updated_at"),
    ] {
        for (a, b) in [("main", "baseline"), ("baseline", "main")] {
            let sql = format!(
                "SELECT COUNT(*) FROM (SELECT {cols} FROM {a}.{table}
                 EXCEPT SELECT {cols} FROM {b}.{table})"
            );
            assert_eq!(value(c, &sql), 0, "{table} {a} -> {b}");
        }
    }
    assert_eq!(
        value(c, "SELECT MAX(version) FROM baseline.schema_migrations"),
        1
    );
    c.execute_batch("DETACH DATABASE baseline").unwrap();
}

fn backup(path: &Path) -> PathBuf {
    only_backup(path, 1)
}

fn only_backup(path: &Path, version: i64) -> PathBuf {
    let suffix = format!(".v{version}.bak");
    let files: Vec<_> = path
        .parent()
        .unwrap()
        .read_dir()
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.file_name().unwrap().to_string_lossy().ends_with(&suffix))
        .collect();
    assert_eq!(files.len(), 1);
    files[0].clone()
}

#[test]
fn keeps_user_records_and_published_rowids_and_backs_up_live_wal() {
    let (v1, path) = legacy("v1-live-wal");
    // Keep the last v1 writer connected. A plain copy of the main file misses committed data.
    assert!(
        path.with_file_name("legere.db-wal")
            .metadata()
            .unwrap()
            .len()
            > 0
    );
    let db = Db::open(&path).unwrap();
    let saved = backup(&path);
    assert!(path
        .parent()
        .unwrap()
        .read_dir()
        .unwrap()
        .all(|entry| !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".v2.bak")));
    db.with_read(|c| {
        check_unchanged(c, &saved);
        assert_eq!(value(c, "SELECT MAX(version) FROM schema_migrations"), 3);
        assert_eq!(value(c, "SELECT COUNT(*) FROM pragma_foreign_key_check"), 0);
        assert_eq!(value(c, "SELECT COUNT(*) FROM pragma_integrity_check WHERE integrity_check<>'ok'"), 0);
        assert_eq!(value(c, "SELECT COUNT(*) FROM page_text WHERE id IN (42,78,901,950)"), 4);
        assert_eq!(value(c, "SELECT COUNT(*) FROM page_text p JOIN documents d ON d.id=p.document_id
                            JOIN page_fts f ON p.id=f.rowid WHERE d.active_gen=p.generation"), 3);
        assert_eq!(value(c, "SELECT COUNT(*) FROM documents WHERE id=3 AND deleted_at IS NOT NULL AND active_gen IS NULL"), 1);
        assert_eq!(value(c, "SELECT COUNT(*) FROM documents WHERE id=4 AND text_state='no_text'"), 1);
        assert_eq!(value(c, "SELECT COUNT(*) FROM documents WHERE id=5 AND text_state='failed' AND index_error_msg='legacy'"), 1);
        assert_eq!(value(c, "SELECT COUNT(*) FROM indexing_jobs WHERE state='queued'"), 0);
        Ok(())
    }).unwrap();
    drop(db);
    drop(v1);
    Db::open(&path).unwrap();
    assert_eq!(backup(&path), saved);
    let v1 = Connection::open(saved).unwrap();
    assert_eq!(
        value(
            &v1,
            "SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'second'"
        ),
        1
    );
    assert_eq!(
        value(
            &v1,
            "SELECT COUNT(*) FROM pragma_table_info('documents') WHERE name='active_gen'"
        ),
        0
    );
}

#[test]
fn quarantines_misaligned_fts_and_deduplicates_interrupted_jobs() {
    let (v1, path) = legacy("v1-interrupted");
    v1.execute_batch(
        "DELETE FROM page_fts WHERE rowid=950;
         INSERT INTO page_fts(rowid,seg_text) VALUES(911,'orphan');
         INSERT INTO indexing_jobs(id,document_id,kind,state,priority,enqueued_at) VALUES
            (4,2,'text','running',10,'a'),(5,2,'text','queued',0,'b'),(6,3,'text','running',10,'c');
         UPDATE documents SET text_state='indexing' WHERE id=2;",
    )
    .unwrap();
    assert_eq!(
        value(
            &v1,
            "SELECT (SELECT COUNT(*) FROM page_text) - (SELECT COUNT(*) FROM page_fts)"
        ),
        0
    );
    drop(v1);
    let db = Db::open(&path).unwrap();
    db.with_read(|c| {
        check_unchanged(c, &backup(&path));
        assert_eq!(value(c, "SELECT COUNT(*) FROM documents WHERE id IN (1,2,3) AND active_gen IS NOT NULL"), 0);
        assert_eq!(value(c, "SELECT COUNT(*) FROM indexing_jobs WHERE state='running'"), 0);
        assert_eq!(value(c, "SELECT COUNT(*) FROM indexing_jobs WHERE state='queued'"), 2);
        assert_eq!(value(c, "SELECT COUNT(*) FROM indexing_jobs WHERE state='queued' AND document_id=2 AND priority=0"), 1);
        assert_eq!(value(c, "SELECT COUNT(*) FROM page_fts WHERE rowid=911"), 0);
        assert_eq!(value(c, "SELECT COUNT(*) FROM page_text p LEFT JOIN page_fts f ON f.rowid=p.id WHERE f.rowid IS NULL"), 0);
        assert_eq!(value(c, "SELECT COUNT(*) FROM page_fts f LEFT JOIN page_text p ON f.rowid=p.id WHERE p.id IS NULL"), 0);
        Ok(())
    }).unwrap();
}

#[test]
fn rollback_repairs_only_the_copy_of_a_misaligned_v1_text_index() {
    let (old, path) = legacy("v1-damaged-rollback");
    old.execute_batch(
        "PRAGMA foreign_keys=OFF;
         DELETE FROM page_fts WHERE rowid=950;
         INSERT INTO page_fts(rowid,seg_text) VALUES(911,'orphan');
         INSERT INTO page_text VALUES(951,999,1,'missing document',16);
         INSERT INTO page_fts(rowid,seg_text) VALUES(951,'missing document');",
    )
    .unwrap();
    let reading_hash = super::migration::reading_data(&old).unwrap();
    drop(old);
    drop(Db::open(&path).unwrap());
    let original = backup(&path);
    let input_hashes = || [&original, &path].map(|file| super::migration::digest(file).unwrap());
    let before = input_hashes();
    let out = path.with_file_name("restored-copy");
    let report = super::restore::prepare_v12(&original, &path, &out).unwrap();
    assert_eq!(input_hashes(), before);
    assert_eq!(report.removed_fts_rows, 2);
    assert_eq!(report.orphaned_text_rows, 1);
    assert_eq!(report.repaired_fts_rows, 1);
    let restored = Connection::open(out.join("legere.db")).unwrap();
    assert_eq!(
        super::migration::reading_data(&restored).unwrap(),
        reading_hash
    );
    assert_eq!(value(&restored, "SELECT COUNT(*) FROM page_text"), 4);
    assert_eq!(value(&restored, "SELECT COUNT(*) FROM page_fts"), 4);
    assert_eq!(
        value(
            &restored,
            "SELECT rowid FROM page_fts WHERE page_fts MATCH 'second'"
        ),
        950
    );
    assert_eq!(
        value(
            &restored,
            "SELECT rowid FROM page_fts WHERE page_fts MATCH 'first'"
        ),
        901
    );
    assert_eq!(
        value(
            &restored,
            "SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'orphan OR missing'"
        ),
        0
    );
    let saved =
        Connection::open_with_flags(&original, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        value(
            &saved,
            "SELECT COUNT(*) FROM page_fts WHERE rowid IN (911,951)"
        ),
        2
    );
    assert_eq!(
        value(&saved, "SELECT COUNT(*) FROM page_fts WHERE rowid=950"),
        0
    );
    assert_eq!(
        value(
            &saved,
            "SELECT COUNT(*) FROM page_text WHERE document_id=999"
        ),
        1
    );
}

#[test]
fn v1_dirty_date_literals_survive_upgrade_and_cannot_block_real_progress() {
    use crate::contracts::dto::{ProgressDto, ReadMode};
    let (old, path) = legacy("v1-dirty-dates");
    old.execute_batch(
        "UPDATE documents SET created_at='now',last_opened_at=NULL;
         UPDATE documents SET last_opened_at='NoW' WHERE id=1;
         UPDATE documents SET last_opened_at='subsecond' WHERE id=2;
         UPDATE documents SET created_at='subsec' WHERE id=4;
         UPDATE documents SET last_opened_at='2025-99-99' WHERE id=5;
         UPDATE reading_progress SET updated_at='now' WHERE document_id=1;",
    )
    .unwrap();
    drop(old);
    let db = Db::open(&path).unwrap();
    let original = backup(&path);
    db.with_read(|c| {
        check_unchanged(c, &original);
        Ok(())
    })
    .unwrap();
    assert!(super::catalog::resume(&db).unwrap().latest.is_none());
    let p = ProgressDto {
        document_id: 1,
        page_no: 1,
        scroll_ratio: 0.1,
        zoom: 1.25,
        mode: ReadMode::Continuous,
        updated_at: "2025-05-01T00:00:00.125Z".into(),
    };
    crate::commands::misc::save_progress(&db, &p).unwrap();
    let latest = super::catalog::resume(&db).unwrap().latest.unwrap();
    assert_eq!((latest.id, latest.progress_page), (1, Some(1)));
    let out = path.parent().unwrap().join("restored");
    super::restore::prepare_v12(&original, &path, &out).unwrap();
    let back = Connection::open(out.join("legere.db")).unwrap();
    assert_eq!(
        value(
            &back,
            "SELECT COUNT(*) FROM reading_progress p JOIN documents d ON d.id=p.document_id
          WHERE d.id=1 AND p.page_no=1 AND p.updated_at=d.last_opened_at
            AND p.updated_at='2025-05-01T00:00:00.125Z'"
        ),
        1
    );
}

#[test]
fn v1_progress_after_clock_correction_survives_late_saves_and_rollback() {
    use super::repo::{ProgressRepo, SqlRepos};
    use crate::commands::misc::save_progress;

    let (old, path) = legacy("v1-clock-correction");
    old.execute_batch(
        "UPDATE reading_progress SET updated_at='2099-12-31T23:59:59Z' WHERE document_id=1;
         UPDATE documents SET last_opened_at='2099-12-31T23:59:59Z' WHERE id=1;",
    )
    .unwrap();
    drop(old);
    let db = Db::open(&path).unwrap();
    let read = || db.with_read(|c| SqlRepos.get(c, 1)).unwrap().unwrap();
    let mut p = read();
    assert_eq!(p.updated_at, "2099-12-31T23:59:59Z");
    p.page_no = 1;
    p.updated_at = "2026-12-16T00:00:00.000Z".into();
    save_progress(&db, &p).unwrap();
    assert_eq!(read().page_no, 2);

    // The reader advances the observed v1 timestamp by one millisecond.
    p.updated_at = "2099-12-31T23:59:59.001Z".into();
    save_progress(&db, &p).unwrap();
    assert_eq!(read().page_no, 1);
    // Even an IPC caller without a separate touch_opened must not pin A
    // above every subsequent opening by writing the logical clock to history.
    let corrected = super::catalog::resume(&db).unwrap().latest.unwrap();
    assert_eq!(corrected.id, 1);
    let corrected_at = corrected.last_opened_at.unwrap();
    assert!(corrected_at.ends_with('Z') && corrected_at.len() == 24);
    assert!(corrected_at.as_str() < "2099-12-31T23:59:59Z");
    let mut other = p.clone();
    other.updated_at = "2100-01-01T00:00:00.000Z".into();
    other.zoom = 2.0;
    save_progress(&db, &other).unwrap();
    p.page_no = 2;
    p.updated_at = "2099-12-31T23:59:59.002Z".into();
    save_progress(&db, &p).unwrap();
    assert_eq!(read().updated_at, other.updated_at);

    let out = path.with_file_name("restored");
    super::restore::prepare_v12(&backup(&path), &path, &out).unwrap();
    let back = Connection::open(out.join("legere.db")).unwrap();
    assert_eq!(
        value(
            &back,
            "SELECT COUNT(*) FROM reading_progress p JOIN documents d ON d.id=p.document_id
             WHERE d.id=1 AND p.page_no=1 AND p.zoom=2.0
               AND p.updated_at='2100-01-01T00:00:00.000Z'"
        ),
        1
    );
    let restored: String = back
        .query_row("SELECT last_opened_at FROM documents WHERE id=1", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(restored, corrected_at);
}

#[test]
fn delayed_progress_after_clock_correction_cannot_displace_the_next_book() {
    use super::repo::{DocumentRepo, ProgressRepo, SqlRepos};
    let (old, path) = legacy("v1-clock-history");
    old.execute_batch(
        "UPDATE reading_progress SET updated_at='2099-12-31T23:59:59Z' WHERE document_id=1;
         UPDATE documents SET last_opened_at='2099-12-31T23:59:59Z' WHERE id=1;",
    )
    .unwrap();
    drop(old);
    let db = Db::open(&path).unwrap();
    let mut delayed = db.with_read(|c| SqlRepos.get(c, 1)).unwrap().unwrap();
    // Represent A's earlier touch with a fixed UTC value. The test must
    // distinguish a late write even when both calls run in one millisecond.
    db.with_write(|c| {
        c.execute(
            "UPDATE documents SET last_opened_at='2025-05-01T00:00:00.125Z' WHERE id=1",
            [],
        )
        .unwrap();
        SqlRepos.touch_opened(c, 2)
    })
    .unwrap();
    delayed.page_no = 1;
    delayed.updated_at = "2099-12-31T23:59:59.001Z".into();
    crate::commands::misc::save_progress(&db, &delayed).unwrap();
    assert_eq!(super::catalog::resume(&db).unwrap().latest.unwrap().id, 2);

    let history = "SELECT COUNT(*) FROM documents d JOIN reading_progress p ON p.document_id=d.id
                   WHERE d.id=1 AND d.last_opened_at='2025-05-01T00:00:00.125Z'
                     AND p.page_no=1 AND p.updated_at='2099-12-31T23:59:59.001Z'";
    assert_eq!(db.with_read(|c| Ok(value(c, history))).unwrap(), 1);
    let out = path.with_file_name("restored");
    super::restore::prepare_v12(&backup(&path), &path, &out).unwrap();
    let back = Connection::open(out.join("legere.db")).unwrap();
    assert_eq!(value(&back, history), 1);
    assert_eq!(
        value(
            &back,
            "SELECT id FROM documents WHERE id IN (1,2) ORDER BY last_opened_at DESC LIMIT 1"
        ),
        2
    );
}

#[test]
fn rollback_keeps_normal_history_and_unconfirmed_future_history() {
    let (old, path) = legacy("v1-clock-guards");
    old.execute_batch(
        "UPDATE documents SET last_opened_at='2025-05-01T00:00:00.125Z' WHERE id=1;
         UPDATE reading_progress SET updated_at='2025-05-01T00:00:00.125Z' WHERE document_id=1;
         UPDATE documents SET last_opened_at='2099-12-31T23:59:59Z' WHERE id=2;
         UPDATE reading_progress SET updated_at='2099-12-31T23:59:59Z' WHERE document_id=2;",
    )
    .unwrap();
    drop(old);
    let db = Db::open(&path).unwrap();
    // A has advanced normally. B has no new progress to confirm a clock
    // correction. Neither can replace its history with an earlier value.
    db.transaction(|c| {
        c.execute_batch(
            "UPDATE documents SET last_opened_at='2024-01-01T00:00:00Z' WHERE id IN (1,2);
             UPDATE reading_progress SET updated_at='2025-05-01T00:00:00.126Z' WHERE document_id=1;",
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    let original = backup(&path);
    let digest = super::migration::digest(&original).unwrap();
    let out = path.with_file_name("restored");
    super::restore::prepare_v12(&original, &path, &out).unwrap();
    assert_eq!(super::migration::digest(&original).unwrap(), digest);
    let back = Connection::open(out.join("legere.db")).unwrap();
    assert_eq!(
        value(
            &back,
            "SELECT COUNT(*) FROM documents d JOIN reading_progress p ON p.document_id=d.id
             WHERE (d.id=1 AND d.last_opened_at='2025-05-01T00:00:00.125Z'
                    AND p.updated_at='2025-05-01T00:00:00.126Z')
                OR (d.id=2 AND d.last_opened_at='2099-12-31T23:59:59Z')"
        ),
        2
    );
}

#[test]
fn a_stale_resume_setting_never_selects_a_newly_imported_book() {
    use super::repo::{DocumentRepo, LibraryRootRepo, NewDocument, SqlRepos};
    for (setting, expected) in [
        ("1", [2, 3, 4]),
        (" 3 ", [1, 2, 4]),
        ("9223372036854775807", [1, 2, 3]),
        ("invalid", [1, 2, 3]),
    ] {
        let (old, path) = legacy("stale-resume");
        old.execute_batch(
            "DELETE FROM page_fts; DELETE FROM library_roots; DELETE FROM app_settings;",
        )
        .unwrap();
        old.execute(
            "INSERT INTO app_settings VALUES('reader.lastDocumentId',?1,'u')",
            [setting],
        )
        .unwrap();
        drop(old);
        let db = Db::open(&path).unwrap();
        db.with_read(|c| {
            check_unchanged(c, &backup(&path));
            Ok(())
        })
        .unwrap();
        let root = db.transaction(|c| SqlRepos.add(c, "new", "new")).unwrap();
        for (i, id) in expected.into_iter().enumerate() {
            let file = format!("book-{i}.pdf");
            let next = db
                .transaction(|c| {
                    SqlRepos.insert_found(
                        c,
                        NewDocument {
                            library_root_id: root.id,
                            rel_path: &file,
                            abs_path: &format!("new/{file}"),
                            file_name: &file,
                            size_bytes: 10,
                            mtime_ms: 12,
                        },
                    )
                })
                .unwrap();
            assert_eq!(next, id);
            assert!(super::catalog::resume(&db)
                .unwrap()
                .active_document_id
                .is_none());
        }
        db.with_read(|c| {
            let value: String = c
                .query_row(
                    "SELECT value FROM app_settings WHERE key='reader.lastDocumentId'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(value, setting);
            Ok(())
        })
        .unwrap();
    }
}

/// Recreate a previously tested v2 build verbatim. It already upgraded a
/// real v1 fixture, changed reading records and has a queued indexing job.
fn previous_v2(tag: &str) -> (Connection, PathBuf) {
    let (mut c, path) = legacy(tag);
    let tx = c
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap();
    let sha = super::migration::backup(&tx, &path, 1).unwrap();
    tx.execute_batch(include_str!("../../migrations/002_index_generations.sql"))
        .unwrap();
    // The earliest build of v2 had this unguarded index. Check that 003
    // actually replaces it on an existing library as well as on a fresh one.
    tx.execute_batch(
        "DROP INDEX idx_docs_last_read;
         CREATE INDEX idx_docs_last_read ON documents(julianday(last_opened_at) DESC,id DESC)
             WHERE deleted_at IS NULL AND last_opened_at IS NOT NULL;",
    )
    .unwrap();
    tx.execute("INSERT INTO migration_origin VALUES(1,?1)", [sha])
        .unwrap();
    tx.execute_batch(
        "INSERT INTO schema_migrations VALUES(2,'002_index_generations','2026-12-16');",
    )
    .unwrap();
    tx.commit().unwrap();
    c.execute_batch(
        "INSERT INTO bookmarks VALUES(27,1,1,'v2','retain',NULL,'a','b');
         UPDATE reading_progress SET page_no=1,updated_at='2026-12-16T00:01:00.230Z' WHERE document_id=1;
         INSERT INTO app_settings VALUES('reader.lastDocumentId','1','u');
         INSERT INTO indexing_jobs(document_id,source_rev,kind,priority,state,enqueued_at)
             VALUES(1,1,'reindex',0,'queued','2026-12-16');"
    ).unwrap();
    (c, path)
}

#[test]
fn v2_upgrade_retains_the_predecessor_queue_and_reading_data_and_can_restore_v1() {
    use super::repo::{BookmarkRepo, LibraryRootRepo, SqlRepos};

    let (old, path) = previous_v2("v2-upgrade");
    let first = backup(&path);
    let hash = super::migration::digest(&first).unwrap();
    let expected = super::migration::reading_data(&old).unwrap();
    let out2 = path.parent().unwrap().join("restored-from-2");
    super::restore::prepare_v12(&first, &path, &out2).unwrap();
    let db = Db::open(&path).unwrap();
    drop(old);
    let second = only_backup(&path, 2);
    let v2 =
        Connection::open_with_flags(&second, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(super::migration::version(&v2).unwrap(), 2);
    assert_eq!(super::migration::reading_data(&v2).unwrap(), expected);
    assert_eq!(
        value(
            &v2,
            "SELECT COUNT(*) FROM sqlite_master WHERE name='record_sequences'"
        ),
        0
    );
    drop(v2);
    db.with_read(|c| {
        assert_eq!(super::migration::version(c)?,3);
        assert_eq!(super::migration::reading_data(c)?,expected);
        assert_eq!(value(c,"SELECT COUNT(*) FROM indexing_jobs WHERE document_id=1 AND state='queued'"),1);
        assert_eq!(value(c,"SELECT COUNT(*) FROM job_sources s JOIN indexing_jobs j ON j.id=s.job_id WHERE j.document_id=1"),1);
        assert_eq!(value(c,"SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'second'"),1);
        for (version,file) in [(1,&first),(2,&second)] {
            let recorded:String=c.query_row("SELECT sha256 FROM migration_origin WHERE prior_version=?1",
                [version],|r|r.get(0)).unwrap();
            assert_eq!(recorded,super::migration::digest(file)?);
        }
        Ok(())
    }).unwrap();
    assert_eq!(
        super::catalog::resume(&db).unwrap().active_document_id,
        Some(1)
    );
    // Both readers accept surrounding spaces. The recovery copy must keep
    // the matching setting byte-for-byte without changing the v2 fixture.
    db.transaction(|c| {
        c.execute(
            "UPDATE app_settings SET value=' 1 ' WHERE key='reader.lastDocumentId'",
            [],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    assert_eq!(
        super::catalog::resume(&db).unwrap().active_document_id,
        Some(1)
    );
    let out3 = path.parent().unwrap().join("restored-from-3");
    super::restore::prepare_v12(&first, &path, &out3).unwrap();
    for (out, setting) in [(out2, "1"), (out3, " 1 ")] {
        let c = Connection::open(out.join("legere.db")).unwrap();
        assert_eq!(
            c.query_row(
                "SELECT value FROM app_settings WHERE key='reader.lastDocumentId'",
                [],
                |r| r.get::<_, String>(0),
            )
            .unwrap(),
            setting
        );
        assert_eq!(super::migration::version(&c).unwrap(), 1);
        assert_eq!(
            value(
                &c,
                "SELECT COUNT(*) FROM bookmarks WHERE id=27 AND document_id=1 AND note='retain'"
            ),
            1
        );
        assert_eq!(
            value(
                &c,
                "SELECT page_no FROM reading_progress WHERE document_id=1"
            ),
            1
        );
    }
    db.transaction(|c| {
        SqlRepos.delete(c, 27)?;
        assert!(SqlRepos.create(c, 1, 1, "new", None, None)?.id > 27);
        SqlRepos.remove(c, 2)?;
        assert!(SqlRepos.add(c, "three", "Third")?.id > 2);
        Ok(())
    })
    .unwrap();
    drop(db);
    Db::open(&path).unwrap();
    assert_eq!(super::migration::digest(&backup(&path)).unwrap(), hash);
    assert_eq!(only_backup(&path, 2), second);
}

#[test]
fn failure_inside_003_rolls_v1_and_v2_back_to_their_exact_starting_schema() {
    for prior in [1, 2] {
        let (mut c, path) = if prior == 1 {
            legacy("fail-003-v1")
        } else {
            previous_v2("fail-003-v2")
        };
        let expected = super::migration::reading_data(&c).unwrap();
        // Fail after the sequence table has been created, and after the
        // entire 002 migration for v1. A partially upgraded v2 is not OK.
        c.execute_batch(
            "CREATE TRIGGER remember_root_id AFTER INSERT ON library_roots BEGIN SELECT 1; END;",
        )
        .unwrap();
        assert!(super::run_migrations(&mut c, &path).is_err());
        assert_eq!(super::migration::version(&c).unwrap(), prior);
        assert_eq!(super::migration::reading_data(&c).unwrap(), expected);
        assert_eq!(
            value(
                &c,
                "SELECT COUNT(*) FROM sqlite_master WHERE name='record_sequences'"
            ),
            0
        );
        assert_eq!(
            value(
                &c,
                "SELECT COUNT(*) FROM pragma_table_info('documents') WHERE name='active_gen'"
            ),
            prior - 1
        );
        assert_eq!(
            value(
                &c,
                "SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'second'"
            ),
            1
        );
        let copy = only_backup(&path, prior);
        let saved =
            Connection::open_with_flags(copy, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(super::migration::version(&saved).unwrap(), prior);
        assert_eq!(super::migration::reading_data(&saved).unwrap(), expected);
        c.execute(
            "UPDATE reading_progress SET page_no=2 WHERE document_id=1",
            [],
        )
        .unwrap();
    }
}

#[test]
fn migration_rolls_back_every_change_on_sqlite_full() {
    let (mut v1, path) = legacy("v1-disk-full");
    let count = value(&v1, "PRAGMA page_count");
    value(&v1, &format!("PRAGMA max_page_count={count}"));
    let err = super::run_migrations(&mut v1, &path).unwrap_err();
    assert!(
        err.detail.as_deref().unwrap_or_default().contains("full"),
        "{err:?}"
    );
    drop(v1);
    let reverted = Connection::open(&path).unwrap();
    check_unchanged(&reverted, &backup(&path));
    assert_eq!(
        value(&reverted, "SELECT MAX(version) FROM schema_migrations"),
        1
    );
    assert_eq!(
        value(
            &reverted,
            "SELECT COUNT(*) FROM pragma_table_info('documents') WHERE name='active_gen'"
        ),
        0
    );
    assert_eq!(
        value(
            &reverted,
            "SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'second'"
        ),
        1
    );
    // Simulate writing with the previous schema after a failed upgrade.
    reverted
        .execute(
            "UPDATE reading_progress SET page_no=1 WHERE document_id=1",
            [],
        )
        .unwrap();
}

#[test]
fn rollback_exports_all_reading_records_and_merges_only_verified_lineage() {
    let (old, path) = legacy("v13-downgrade");
    drop(old);
    let db = Db::open(&path).unwrap();
    let origin = backup(&path);
    let original_hash = super::migration::digest(&origin).unwrap();
    let output = path.parent().unwrap().join("restored");
    db.transaction(|c| {
        c.execute_batch(
            "UPDATE reading_progress SET page_no=1,zoom=1.25,updated_at='2026-12-16T00:00:01.340Z'
              WHERE document_id=1;
             UPDATE documents SET last_opened_at='2026-12-16T00:00:01.340Z' WHERE id=1;
             UPDATE documents SET source_rev=2,active_gen=NULL,text_state='pending' WHERE id=2;
             UPDATE reading_progress SET page_no=2 WHERE document_id=2;
             DELETE FROM bookmarks;
             INSERT INTO bookmarks VALUES(20,1,1,'after','merged',NULL,'a','b');
             INSERT INTO documents(id,library_root_id,rel_path,rel_path_key,abs_path,abs_path_key,
              file_name,size_bytes,mtime_ms,created_at,updated_at)
              VALUES (6,1,'extra','extra','one/extra','one/extra','extra',10,700,'a','b');
             INSERT INTO reading_progress VALUES(6,7,0.5,1.25,'single','c');
             INSERT INTO bookmarks VALUES(22,6,1,'new',NULL,NULL,'u','v');
             UPDATE app_settings SET value='\"dark\"' WHERE key='ui.theme';
             INSERT INTO app_settings VALUES('reader.lastDocumentId','6','u');
             DELETE FROM documents WHERE id=5;",
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    // Keep the upgraded database open to exercise committed WAL data.
    let report = super::restore::prepare_v12(&origin, &path, &output).unwrap();
    assert_eq!(report.matched_documents, 2);
    assert_eq!(report.unmerged_documents, 4);
    assert_eq!(report.new_documents, 1);
    assert_eq!(report.progress_records, 1);
    assert_eq!(report.bookmarks, 1);
    assert_eq!(report.reassigned_bookmark_ids, 1);
    let previous = Connection::open(output.join("legere.db")).unwrap();
    assert_eq!(
        value(&previous, "SELECT MAX(version) FROM schema_migrations"),
        1
    );
    assert_eq!(value(&previous, "SELECT COUNT(*) FROM bookmarks"), 2);
    assert_eq!(
        value(
            &previous,
            "SELECT COUNT(*) FROM bookmarks WHERE id=20 AND document_id=2 AND title='书签'"
        ),
        1
    );
    assert_eq!(value(&previous,"SELECT COUNT(*) FROM bookmarks WHERE document_id=1 AND title='after' AND note='merged'"),1);
    assert_eq!(
        value(
            &previous,
            "SELECT page_no FROM reading_progress WHERE document_id=1"
        ),
        1
    );
    assert_eq!(
        value(
            &previous,
            "SELECT page_no FROM reading_progress WHERE document_id=2"
        ),
        1
    );
    assert_eq!(
        value(&previous, "SELECT COUNT(*) FROM documents WHERE id=6"),
        0
    );
    assert_eq!(value(&previous,"SELECT COUNT(*) FROM documents WHERE id=1 AND last_opened_at='2026-12-16T00:00:01.340Z'"),1);
    assert_eq!(
        value(
            &previous,
            "SELECT COUNT(*) FROM app_settings WHERE key='ui.theme' AND value='\"dark\"'"
        ),
        1
    );
    assert_eq!(
        value(
            &previous,
            "SELECT COUNT(*) FROM app_settings WHERE key='reader.lastDocumentId'"
        ),
        0
    );
    let rescue = Connection::open(output.join("reading-v13.sqlite")).unwrap();
    assert_eq!(value(&rescue, "SELECT COUNT(*) FROM reading_progress"), 3);
    assert_eq!(
        value(
            &rescue,
            "SELECT page_no FROM reading_progress WHERE document_id=6"
        ),
        7
    );
    assert_eq!(
        value(
            &rescue,
            "SELECT COUNT(*) FROM bookmarks WHERE document_id=6"
        ),
        1
    );
    let list: serde_json::Value =
        serde_json::from_slice(&std::fs::read(output.join("unmerged.json")).unwrap()).unwrap();
    let reasons = list
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v["reason"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(
        reasons,
        [
            "source_revised",
            "soft_deleted",
            "removed_since_upgrade",
            "added_since_upgrade"
        ]
    );
    // Any existing destination must be rejected, without changing the source or previous result.
    assert!(super::restore::prepare_v12(&origin, &path, &output).is_err());
    assert_eq!(super::migration::digest(&origin).unwrap(), original_hash);
    db.with_read(|c| {
        assert_eq!(value(c, "SELECT MAX(version) FROM schema_migrations"), 3);
        assert_eq!(value(c, "SELECT COUNT(*) FROM reading_progress"), 3);
        Ok(())
    })
    .unwrap();
}

#[test]
fn rollback_refuses_unknown_backups_or_preexisting_directories() {
    let (old, path) = legacy("v13-rollback-guard");
    drop(old);
    let db = Db::open(&path).unwrap();
    let saved = backup(&path);
    let out = path.parent().unwrap().join("must-not-exist");
    let other = path.with_file_name("other.bak");
    std::fs::copy(&saved, &other).unwrap();
    Connection::open(&other)
        .unwrap()
        .execute("UPDATE app_settings SET value='different'", [])
        .unwrap();
    assert!(super::restore::prepare_v12(&other, &path, &out).is_err());
    assert!(!out.exists());
    let clean = path.with_file_name("fresh.db");
    Db::open(&clean).unwrap();
    assert!(super::restore::prepare_v12(&saved, &clean, &out).is_err());
    assert!(!out.exists());
    std::fs::create_dir(&out).unwrap();
    assert!(super::restore::prepare_v12(&saved, &path, &out).is_err());
    assert_eq!(out.read_dir().unwrap().count(), 0);
    drop(db);
}

#[test]
fn migration_aborts_if_a_user_field_changes_even_when_counts_match() {
    let (mut v1, path) = legacy("v1-record-mismatch");
    v1.execute_batch(
        "CREATE TRIGGER injected_update AFTER UPDATE ON documents
        BEGIN UPDATE bookmarks SET note='changed in migration' WHERE id=19; END;",
    )
    .unwrap();
    let err = super::run_migrations(&mut v1, &path).unwrap_err();
    assert!(err.message.contains("阅读记录不一致"), "{err:?}");
    assert_eq!(value(&v1, "SELECT MAX(version) FROM schema_migrations"), 1);
    assert_eq!(
        value(
            &v1,
            "SELECT COUNT(*) FROM bookmarks WHERE id=19 AND note='note'"
        ),
        1
    );
    check_unchanged(&v1, &backup(&path));
}

#[test]
fn rollback_keeps_newer_v1_progress_and_never_replaces_a_racing_target() {
    let (old, path) = legacy("v13-stale-rollback");
    old.execute_batch(
        "UPDATE reading_progress SET updated_at='2026-05-01T12:00:00.950Z' WHERE document_id=1;
         INSERT INTO app_settings VALUES('reader.lastDocumentId','2','u');",
    )
    .unwrap();
    drop(old);
    let db = Db::open(&path).unwrap();
    db.transaction(|c|{
        c.execute_batch(
            "UPDATE reading_progress SET page_no=1,updated_at='2026-05-01T12:00:00Z' WHERE document_id=1;
             DELETE FROM documents WHERE id=2;"
        ).unwrap();
        Ok(())
    }).unwrap();
    let saved = backup(&path);
    let out = path.with_file_name("restore");
    super::restore::prepare_v12(&saved, &path, &out).unwrap();
    let old = Connection::open(out.join("legere.db")).unwrap();
    assert_eq!(
        value(
            &old,
            "SELECT page_no FROM reading_progress WHERE document_id=1"
        ),
        2
    );
    assert_eq!(
        value(
            &old,
            "SELECT COUNT(*) FROM app_settings WHERE key='reader.lastDocumentId'"
        ),
        0
    );
    let staging = out.join("staging.bin");
    let target = out.join("someone-else.bin");
    std::fs::write(&staging, b"new").unwrap();
    std::fs::write(&target, b"previous").unwrap();
    assert!(super::publish_new(&staging, &target).is_err());
    assert_eq!(std::fs::read(&target).unwrap(), b"previous");
    assert_eq!(std::fs::read(&staging).unwrap(), b"new");
}
