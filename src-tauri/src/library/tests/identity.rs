use std::{fs, path::Path};

use super::{far_future, scan_fixture, scan_root_with_now, temp_dir, write_pdf};
use crate::commands::library::replace_root;
use crate::contracts::dto::{ProgressDto, ReadMode};
use crate::db::repo::{BookmarkRepo, DocumentRepo, LibraryRootRepo, ProgressRepo, SqlRepos};
use crate::db::Db;
use crate::error::ApiErrorCode;
use crate::library::roots::RootPlan;

fn path(dir: &Path) -> String {
    dir.to_string_lossy().replace('\\', "/")
}

fn mark(db: &Db, name: &str, page: i64) -> i64 {
    db.transaction(|conn| {
        let id = SqlRepos
            .list_recent(conn, 20)?
            .into_iter()
            .find(|r| r.file_name == name)
            .unwrap()
            .id;
        SqlRepos.create(conn, id, page, name, None, None)?;
        SqlRepos.upsert(
            conn,
            &ProgressDto {
                document_id: id,
                page_no: page,
                zoom: 1.25,
                mode: ReadMode::Single,
                scroll_ratio: 0.31,
                updated_at: "2026-01-01T00:00:00Z".into(),
            },
        )?;
        Ok(id)
    })
    .unwrap()
}

fn check(db: &Db, id: i64, original: &str, page: i64, visible: Option<&str>) {
    db.with_read(|c| {
        let marks = BookmarkRepo::list(&SqlRepos, c, id)?;
        assert_eq!(marks.len(), 1);
        assert_eq!(
            (marks[0].title.as_str(), marks[0].page_no),
            (original, page)
        );
        assert_eq!(ProgressRepo::get(&SqlRepos, c, id)?.unwrap().page_no, page);
        let docs = SqlRepos.list_recent(c, 20)?;
        assert_eq!(
            docs.iter()
                .find(|doc| doc.id == id)
                .map(|doc| doc.rel_path.as_str()),
            visible
        );
        Ok(())
    })
    .unwrap();
}

fn check_fresh(db: &Db, name: &str, old: i64) -> i64 {
    db.with_read(|conn| {
        let id = SqlRepos
            .list_recent(conn, 20)?
            .into_iter()
            .find(|doc| doc.rel_path == name)
            .unwrap()
            .id;
        assert_ne!(id, old);
        assert!(BookmarkRepo::list(&SqlRepos, conn, id)?.is_empty());
        assert!(ProgressRepo::get(&SqlRepos, conn, id)?.is_none());
        Ok(id)
    })
    .unwrap()
}

#[test]
fn v12_nested_roots_keep_ownership_and_import_unrelated_books() {
    use crate::db::repo::path_key;
    use crate::index::source::FileVersion;
    use rusqlite::{params, Connection};

    let base = temp_dir("v12-overlap");
    let dir = base.join("books");
    let child = dir.join("Sub_%");
    let database = base.join("isolated.db");
    let old = Connection::open(&database).unwrap();
    old.execute_batch(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at TEXT NOT NULL);
         INSERT INTO schema_migrations VALUES(1,'001_init','2025-01-01');",
    )
    .unwrap();
    old.execute_batch(include_str!("../../../migrations/001_init.sql"))
        .unwrap();
    old.execute(
        "INSERT INTO library_roots(id,path,display_name,created_at)
         VALUES(1,?1,'child','a'),(2,?2,'parent','b')",
        [path(&child), path(&dir)],
    )
    .unwrap();
    // A library from v1.2 can have books owned in both directions. The child
    // also has a missing document whose file has just returned to disk.
    for (id, root, name, deleted) in [
        (7, 1, "x.pdf", None),
        (8, 1, "back.pdf", Some("2025-01-01")),
        (9, 2, "y.pdf", None),
    ] {
        write_pdf(&child, name, b"legacy");
        let file = child.join(name);
        let version = FileVersion::at_path(&file).unwrap();
        let rel = if root == 1 {
            name.to_owned()
        } else {
            format!("Sub_%/{name}")
        };
        old.execute(
            "INSERT INTO documents(id,library_root_id,rel_path,rel_path_key,abs_path,abs_path_key,
             file_name,size_bytes,mtime_ms,page_count,meta_state,text_state,deleted_at,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,10,'ok','no_text',?10,'a','a')",
            params![id, root, rel, path_key(&rel), path(&file), path_key(&path(&file)),
                    name, version.size, version.mtime, deleted],
        )
        .unwrap();
    }
    old.execute_batch(
        "INSERT INTO bookmarks(document_id,page_no,title,created_at,updated_at)
           SELECT id,id,file_name,'a','a' FROM documents;
         INSERT INTO reading_progress(document_id,page_no,updated_at)
           SELECT id,id,'a' FROM documents;",
    )
    .unwrap();
    drop(old);
    write_pdf(&dir, "x.pdf", b"independent file with the same name");
    let db = Db::open(&database).unwrap();
    let scan = |id, dir: &Path| scan_root_with_now(&db, id, dir, far_future()).unwrap();
    let parent = scan(2, &dir);
    assert_eq!((parent.added, parent.revived, parent.updated), (1, 0, 0));
    assert_eq!(parent.changed_ids, [10]);
    check(&db, 8, "back.pdf", 8, None);
    assert_eq!(scan(1, &child).changed_ids, [8]);
    assert!(scan(2, &dir).changed_ids.is_empty());
    assert!(scan(1, &child).changed_ids.is_empty());
    check(&db, 7, "x.pdf", 7, Some("x.pdf"));
    check(&db, 8, "back.pdf", 8, Some("back.pdf"));
    check(&db, 9, "y.pdf", 9, Some("Sub_%/y.pdf"));
    db.with_read(|c| {
        let mut docs = SqlRepos.list_recent(c, 20)?;
        docs.sort_by_key(|d| d.id);
        assert_eq!(
            docs.iter().map(|d| d.library_root_id).collect::<Vec<_>>(),
            [1, 1, 2, 2]
        );
        assert_eq!(docs[3].rel_path, "x.pdf");
        assert!(BookmarkRepo::list(&SqlRepos, c, 10)?.is_empty());
        assert!(ProgressRepo::get(&SqlRepos, c, 10)?.is_none());
        let jobs: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM indexing_jobs WHERE state='queued'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(jobs, 2);
        Ok(())
    })
    .unwrap();
}

#[test]
fn concurrent_nested_scans_recheck_claims_between_batches() {
    let base = temp_dir("overlap-batches");
    let (db, parent, dir) = scan_fixture(&base);
    let child = dir.join("child");
    for i in 0..130 {
        write_pdf(&child, &format!("{i}.pdf"), b"book");
    }
    let peer = Db::open(db.path()).unwrap();
    let nested = peer
        .transaction(|c| SqlRepos.add(c, &path(&child), "child"))
        .unwrap()
        .id;
    // Force a second connection to claim every outstanding path between
    // batches of the first scan. This interleaving must not depend on timing.
    let mut competing = None;
    let first = crate::library::scan::scan_incremental(&db, parent, &dir, far_future(), |_| {
        assert!(competing.is_none());
        competing = Some(scan_root_with_now(&peer, nested, &child, far_future()).unwrap());
    })
    .unwrap();
    let second = competing.unwrap();
    assert_eq!((first.added, second.added), (64, 66));
    assert_eq!(
        (first.changed_ids.len(), second.changed_ids.len()),
        (64, 66)
    );
    assert!(scan_root_with_now(&db, parent, &dir, far_future())
        .unwrap()
        .changed_ids
        .is_empty());
    assert!(scan_root_with_now(&peer, nested, &child, far_future())
        .unwrap()
        .changed_ids
        .is_empty());
    db.with_read(|c| {
        assert_eq!(SqlRepos.facts_by_root(c, parent)?.len(), first.added);
        assert_eq!(SqlRepos.facts_by_root(c, nested)?.len(), second.added);
        let jobs: i64 = c
            .query_row(
                "SELECT COUNT(*) FROM indexing_jobs j JOIN job_sources s ON s.job_id=j.id
             JOIN documents d ON d.id=j.document_id AND d.library_root_id=s.root_id
             WHERE j.state='queued' AND d.deleted_at IS NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(jobs, 130);
        Ok(())
    })
    .unwrap();
}

#[test]
fn interrupted_move_recovers_after_restart_even_when_the_name_is_reused() {
    for reuse in [true, false] {
        let base = temp_dir("interrupted-move");
        let (db, root, dir) = scan_fixture(&base);
        write_pdf(&dir, "a.pdf", b"old");
        scan_root_with_now(&db, root, &dir, far_future()).unwrap();
        let a = mark(&db, "a.pdf", 7);
        let temp = dir.join("temp");
        fs::rename(dir.join("a.pdf"), &temp).unwrap();
        assert_eq!(
            scan_root_with_now(&db, root, &dir, far_future())
                .unwrap()
                .removed,
            1
        );
        check(&db, a, "a.pdf", 7, None);
        let database = db.path().to_owned();
        drop(db);
        let db = Db::open(&database).unwrap();
        fs::rename(&temp, dir.join("b.pdf")).unwrap();
        if reuse {
            write_pdf(&dir, "a.pdf", b"new");
        }
        let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
        let result = scan();
        check(&db, a, "a.pdf", 7, Some("b.pdf"));
        assert_eq!((result.revived, result.added), (1, usize::from(reuse)));
        if reuse {
            check_fresh(&db, "a.pdf", a);
        }
        assert!(scan().changed_ids.is_empty());
    }
}

#[test]
fn interrupted_move_preserves_reading_data_if_new_file_arrives_first() {
    let base = temp_dir("interrupted-reuse");
    let (db, root, dir) = scan_fixture(&base);
    let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    write_pdf(&dir, "a.pdf", b"old");
    scan();
    let a = mark(&db, "a.pdf", 7);
    let temp = dir.join("temp");
    fs::rename(dir.join("a.pdf"), &temp).unwrap();
    assert_eq!(scan().removed, 1);
    write_pdf(&dir, "a.pdf", b"new");
    db.transaction(|tx| {
        tx.execute_batch(
            "CREATE TRIGGER fail_reuse BEFORE INSERT ON documents
             BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END;",
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    assert!(scan_root_with_now(&db, root, &dir, far_future()).is_err());
    db.transaction(|tx| {
        tx.execute_batch("DROP TRIGGER fail_reuse").unwrap();
        let facts = SqlRepos.facts_by_root(tx, root)?;
        assert_eq!(facts.len(), 1);
        assert_eq!(facts[0].rel_path_key, "a.pdf");
        Ok(())
    })
    .unwrap();
    check(&db, a, "a.pdf", 7, None);
    let new = scan();
    assert_eq!((new.added, new.revived), (1, 0));
    let replacement = check_fresh(&db, "a.pdf", a);
    check(&db, a, "a.pdf", 7, None);
    assert!(scan().changed_ids.is_empty());
    fs::rename(&temp, dir.join("b.pdf")).unwrap();
    assert_eq!(scan().revived, 1);
    check(&db, a, "a.pdf", 7, Some("b.pdf"));
    assert_eq!(check_fresh(&db, "a.pdf", a), replacement);
    assert!(scan().changed_ids.is_empty());
}

#[test]
fn interrupted_move_swaps_two_books_after_the_watcher_sees_them_missing() {
    let base = temp_dir("interrupted-swap");
    let (db, root, dir) = scan_fixture(&base);
    let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    write_pdf(&dir, "a.pdf", b"a");
    write_pdf(&dir, "b.pdf", b"book B");
    scan();
    let a = mark(&db, "a.pdf", 7);
    let b = mark(&db, "b.pdf", 13);
    fs::rename(dir.join("a.pdf"), dir.join("temp-a")).unwrap();
    fs::rename(dir.join("b.pdf"), dir.join("temp-b")).unwrap();
    assert_eq!(scan().removed, 2);
    fs::rename(dir.join("temp-a"), dir.join("b.pdf")).unwrap();
    fs::rename(dir.join("temp-b"), dir.join("a.pdf")).unwrap();
    let result = scan();
    check(&db, a, "a.pdf", 7, Some("b.pdf"));
    check(&db, b, "b.pdf", 13, Some("a.pdf"));
    assert_eq!((result.revived, result.added), (2, 0));
    assert!(scan().changed_ids.is_empty());
}

#[test]
fn interrupted_move_does_not_reassign_a_surviving_hard_link() {
    let base = temp_dir("interrupted-hard-link");
    let (db, root, dir) = scan_fixture(&base);
    let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    write_pdf(&dir, "a.pdf", b"a");
    fs::hard_link(dir.join("a.pdf"), dir.join("b.pdf")).unwrap();
    scan();
    let a = mark(&db, "a.pdf", 7);
    let b = mark(&db, "b.pdf", 13);
    fs::rename(dir.join("a.pdf"), dir.join("temp")).unwrap();
    assert_eq!(scan().removed, 1);
    fs::rename(dir.join("b.pdf"), dir.join("c.pdf")).unwrap();
    scan();
    check(&db, a, "a.pdf", 7, None);
    check(&db, b, "b.pdf", 13, None);
    let c = check_fresh(&db, "c.pdf", a);
    assert_ne!(c, b);
    fs::rename(dir.join("temp"), dir.join("a.pdf")).unwrap();
    fs::rename(dir.join("c.pdf"), dir.join("b.pdf")).unwrap();
    scan();
    check(&db, a, "a.pdf", 7, Some("a.pdf"));
    check(&db, b, "b.pdf", 13, Some("b.pdf"));
    assert!(scan().changed_ids.is_empty());
}

#[test]
fn interrupted_move_rejects_recycled_file_numbers() {
    use super::{diff, f, fact};
    let mut old = fact(1, "a.pdf", 3, 100, true);
    let mut new = f("b.pdf", 3, 100);
    #[cfg(windows)]
    let (before, recycled) = ("a-b-101-202-303-3", "a-b-777-202-888-3");
    #[cfg(unix)]
    let (before, recycled) = ("a-b-101-202-303-404-3", "a-b-101-777-888-999-3");
    #[cfg(not(any(windows, unix)))]
    let (before, recycled) = ("a", "b");
    old.file_identity = Some(before.into());
    new.identity = recycled.into();
    for key in ["a.pdf", ".legere-displaced/1"] {
        old.rel_path_key = key.into();
        let changes = diff(std::slice::from_ref(&old), std::slice::from_ref(&new));
        assert_eq!(changes.insert.len(), 1);
        assert!(changes.revive.is_empty());
    }
}

#[cfg(any(windows, unix))]
#[test]
fn interrupted_move_stale_number_does_not_hide_a_later_valid_rename() {
    use super::{diff, f, fact};
    let mut old = fact(1, "a.pdf", 3, 100, true);
    let mut active = fact(2, "b.pdf", 3, 101, false);
    let mut moved = f("c.pdf", 3, 101);
    #[cfg(windows)]
    let (retired, current, renamed) = ("a-b-1-2-3-3", "a-b-4-5-6-3", "a-b-4-5-7-3");
    #[cfg(unix)]
    let (retired, current, renamed) = ("a-b-1-2-3-4-3", "a-b-5-6-7-8-3", "a-b-5-6-9-a-3");
    old.file_identity = Some(retired.into());
    active.file_identity = Some(current.into());
    moved.identity = renamed.into();
    for existing in [[old.clone(), active.clone()], [active, old]] {
        let changes = diff(&existing, std::slice::from_ref(&moved));
        assert_eq!(changes.moved, vec![(2, moved.clone())]);
        assert!(
            changes.revive.is_empty() && changes.insert.is_empty() && changes.remove.is_empty()
        );
    }
}

#[test]
fn interrupted_move_can_be_undone_then_edited_in_place() {
    let base = temp_dir("interrupted-undo");
    let (db, root, dir) = scan_fixture(&base);
    let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    write_pdf(&dir, "a.pdf", b"old");
    scan();
    let a = mark(&db, "a.pdf", 7);
    fs::rename(dir.join("a.pdf"), dir.join("temp")).unwrap();
    assert_eq!(scan().removed, 1);
    fs::rename(dir.join("temp"), dir.join("a.pdf")).unwrap();
    assert_eq!(scan().revived, 1);
    check(&db, a, "a.pdf", 7, Some("a.pdf"));
    write_pdf(&dir, "a.pdf", b"edited");
    assert_eq!(scan().updated, 1);
    check(&db, a, "a.pdf", 7, Some("a.pdf"));
    assert!(scan().changed_ids.is_empty());
}

#[test]
fn settling_move_retains_original_id_and_reading_records() {
    let base = temp_dir("settling-move");
    let (db, root, dir) = scan_fixture(&base);
    write_pdf(&dir, "a.pdf", b"A");
    scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    let a = mark(&db, "a.pdf", 7);
    fs::rename(dir.join("a.pdf"), dir.join("b.pdf")).unwrap();
    let waiting = scan_root_with_now(&db, root, &dir, 0).unwrap();
    assert_eq!((waiting.settling, waiting.removed), (1, 0));
    assert!(waiting.changed_ids.is_empty() && waiting.retry_in.is_some());
    let done = scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    assert_eq!(done.changed_ids, [a]);
    check(&db, a, "a.pdf", 7, Some("b.pdf"));
}

#[test]
fn moving_onto_a_deleted_path_does_not_adopt_the_previous_bookmarks() {
    let base = temp_dir("move-revive");
    let (db, root, dir) = scan_fixture(&base);
    write_pdf(&dir, "a.pdf", b"A");
    write_pdf(&dir, "b.pdf", b"B");
    let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    scan();
    let a = mark(&db, "a.pdf", 7);
    let b = mark(&db, "b.pdf", 13);
    let held = base.join("other.book");
    fs::rename(dir.join("b.pdf"), &held).unwrap();
    assert_eq!(scan().removed, 1);
    fs::rename(dir.join("a.pdf"), dir.join("b.pdf")).unwrap();
    scan();
    check(&db, a, "a.pdf", 7, Some("b.pdf"));
    check(&db, b, "b.pdf", 13, None);
    assert!(scan().changed_ids.is_empty());
    fs::rename(dir.join("b.pdf"), dir.join("c.pdf")).unwrap();
    fs::rename(held, dir.join("b.pdf")).unwrap();
    scan();
    check(&db, a, "a.pdf", 7, Some("c.pdf"));
    check(&db, b, "b.pdf", 13, Some("b.pdf"));
    assert!(scan().changed_ids.is_empty());
}

#[test]
fn swapping_two_filenames_keeps_both_identified_books() {
    let base = temp_dir("swap");
    let (db, root, dir) = scan_fixture(&base);
    write_pdf(&dir, "a.pdf", b"A");
    write_pdf(&dir, "b.pdf", b"B");
    let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    scan();
    let a = mark(&db, "a.pdf", 7);
    let b = mark(&db, "b.pdf", 13);
    fs::rename(dir.join("a.pdf"), dir.join("temp")).unwrap();
    fs::rename(dir.join("b.pdf"), dir.join("a.pdf")).unwrap();
    fs::rename(dir.join("temp"), dir.join("b.pdf")).unwrap();
    db.transaction(|tx| {
        tx.execute_batch(
            "CREATE TRIGGER fail_swap BEFORE UPDATE OF rel_path ON documents
                          BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END;",
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    assert!(scan_root_with_now(&db, root, &dir, far_future()).is_err());
    check(&db, a, "a.pdf", 7, Some("a.pdf"));
    check(&db, b, "b.pdf", 13, Some("b.pdf"));
    db.transaction(|tx| {
        tx.execute_batch("DROP TRIGGER fail_swap").unwrap();
        for fact in SqlRepos.facts_by_root(tx, root)? {
            assert_eq!(fact.rel_path_key, fact.rel_path);
        }
        Ok(())
    })
    .unwrap();
    let moved = scan();
    assert_eq!((moved.updated, moved.removed, moved.added), (2, 0, 0));
    check(&db, a, "a.pdf", 7, Some("b.pdf"));
    check(&db, b, "b.pdf", 13, Some("a.pdf"));
    assert!(scan().changed_ids.is_empty());
}

#[test]
fn new_book_arriving_at_the_source_of_a_move_starts_without_old_progress() {
    let base = temp_dir("move-and-replace");
    let (db, root, dir) = scan_fixture(&base);
    write_pdf(&dir, "a.pdf", b"old");
    let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    scan();
    let a = mark(&db, "a.pdf", 7);
    fs::rename(dir.join("a.pdf"), dir.join("b.pdf")).unwrap();
    write_pdf(&dir, "a.pdf", b"new");
    let done = scan();
    assert_eq!((done.added, done.updated, done.removed), (1, 1, 0));
    check(&db, a, "a.pdf", 7, Some("b.pdf"));
    db.with_read(|tx| {
        let docs = SqlRepos.list_recent(tx, 8)?;
        let new = docs.iter().find(|d| d.rel_path == "a.pdf").unwrap();
        assert_ne!(a, new.id);
        assert!(BookmarkRepo::list(&SqlRepos, tx, new.id)?.is_empty());
        assert!(ProgressRepo::get(&SqlRepos, tx, new.id)?.is_none());
        Ok(())
    })
    .unwrap();
    assert!(scan().changed_ids.is_empty());
}

#[test]
fn hard_links_never_merge_independent_bookmarks() {
    let base = temp_dir("hard-links");
    let (db, root, dir) = scan_fixture(&base);
    write_pdf(&dir, "a.pdf", b"A");
    fs::hard_link(dir.join("a.pdf"), dir.join("b.pdf")).unwrap();
    let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    assert_eq!(scan().added, 2);
    let a = mark(&db, "a.pdf", 7);
    let b = mark(&db, "b.pdf", 13);
    assert_ne!(a, b);
    assert!(scan().changed_ids.is_empty());
    fs::rename(dir.join("b.pdf"), dir.join("c.pdf")).unwrap();
    let changed = scan();
    assert_eq!((changed.added, changed.removed), (1, 1));
    check(&db, a, "a.pdf", 7, Some("a.pdf"));
    check(&db, b, "b.pdf", 13, None);
    fs::rename(dir.join("c.pdf"), dir.join("b.pdf")).unwrap();
    scan();
    check(&db, b, "b.pdf", 13, Some("b.pdf"));
}

#[test]
fn adding_nested_roots_or_racing_plans_keeps_the_original_catalog() {
    let base = temp_dir("add-race");
    let (db, root, dir) = scan_fixture(&base);
    write_pdf(&dir, "sub/a.pdf", b"A");
    scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    let a = mark(&db, "a.pdf", 7);
    for folder in [dir.join("sub"), base.to_path_buf()] {
        let result = RootPlan::prepare(&db, &path(&folder), None);
        assert_eq!(result.err().unwrap().code, ApiErrorCode::InvalidArg);
    }
    let same = RootPlan::prepare(&db, &path(&dir.join("sub/..")), None).unwrap();
    assert_eq!(same.add(&db, "alias").unwrap().id, root);
    let sibling = base.join("bookshelf");
    fs::create_dir_all(sibling.join("sub")).unwrap();
    let first = RootPlan::prepare(&db, &path(&sibling), None).unwrap();
    let other = RootPlan::prepare(&db, &path(&sibling.join("sub")), None).unwrap();
    first.add(&db, "sibling").unwrap();
    assert_eq!(
        other.add(&db, "nested").unwrap_err().code,
        ApiErrorCode::Busy
    );
    assert_eq!(
        db.with_read(|tx| LibraryRootRepo::list(&SqlRepos, tx))
            .unwrap()
            .len(),
        2
    );
    check(&db, a, "a.pdf", 7, Some("sub/a.pdf"));
}

#[test]
fn nested_roots_and_aliases_do_not_purge_user_data() {
    let base = temp_dir("nested");
    let (db, root, dir) = scan_fixture(&base);
    let other = base.join("shelf").join("branch");
    write_pdf(&dir, "a.pdf", b"A");
    write_pdf(&other, "sub/b.pdf", b"B");
    let second = db
        .transaction(|tx| SqlRepos.add(tx, &path(&other), "second"))
        .unwrap()
        .id;
    scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    scan_root_with_now(&db, second, &other, far_future()).unwrap();
    let a = mark(&db, "a.pdf", 7);
    let b = mark(&db, "b.pdf", 13);
    for rejected in [other.join("sub"), base.join("shelf"), other.join("sub/..")] {
        let err = replace_root(&db, root, &path(&rejected)).unwrap_err();
        assert_eq!(err.code, ApiErrorCode::InvalidArg);
        check(&db, a, "a.pdf", 7, Some("a.pdf"));
        check(&db, b, "b.pdf", 13, Some("sub/b.pdf"));
    }
    assert!(
        !replace_root(&db, root, &path(&dir.join("../books")))
            .unwrap()
            .1
    );
    check(&db, a, "a.pdf", 7, Some("a.pdf"));
}

#[test]
fn recent_sort_preserves_mixed_fractional_precisions() {
    let base = temp_dir("recent");
    let (db, root, dir) = scan_fixture(&base);
    write_pdf(&dir, "a.pdf", b"A");
    write_pdf(&dir, "b.pdf", b"B");
    scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    db.transaction(|c| {
        c.execute("UPDATE documents SET last_opened_at=CASE file_name WHEN 'a.pdf' THEN '2026-01-01T00:00:00Z' ELSE '2026-01-01T00:00:00.950Z' END", []).unwrap();
        Ok(())
    }).unwrap();
    db.with_read(|conn| {
        assert_eq!(SqlRepos.list_recent(conn, 1)?[0].file_name, "b.pdf");
        assert_eq!(SqlRepos.list_page(conn, 0, 1)?.items[0].file_name, "b.pdf");
        assert_eq!(
            SqlRepos
                .list_filtered(conn, None, "recent", "asc", 0, 1)?
                .items[0]
                .file_name,
            "a.pdf"
        );
        Ok(())
    })
    .unwrap();
}

#[test]
fn malformed_legacy_dates_are_retained_and_recent_views_use_time_indexes() {
    use crate::db::catalog::{resume, LAST_READ_TIME, RECENT_TIME};
    let base = temp_dir("non-date");
    let (db, root, dir) = scan_fixture(&base);
    write_pdf(&dir, "a.pdf", b"A");
    write_pdf(&dir, "b.pdf", b"B");
    scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    db.transaction(|tx| {
        tx.execute(
            "UPDATE documents SET last_opened_at='2026-01-01T00:00:00Z' WHERE file_name='a.pdf'",
            [],
        )
        .unwrap();
        for invalid in [
            "now",
            "NoW",
            "utc",
            "localtime",
            "",
            "bad-date",
            "2026-xx-42",
        ] {
            tx.execute(
                "UPDATE documents SET created_at=?1,last_opened_at=NULL WHERE file_name='b.pdf'",
                [invalid],
            )
            .unwrap();
            assert_eq!(SqlRepos.list_recent(tx, 1)?[0].file_name, "a.pdf");
            tx.execute(
                "UPDATE documents SET last_opened_at=?1 WHERE file_name='b.pdf'",
                [invalid],
            )
            .unwrap();
            let rows = SqlRepos.list_recent(tx, 2)?;
            assert_eq!(rows[0].file_name, "a.pdf");
            assert_eq!(rows[1].last_opened_at.as_deref(), Some(invalid));
        }
        Ok(())
    })
    .unwrap();
    assert_eq!(resume(&db).unwrap().latest.unwrap().file_name, "a.pdf");
    db.with_read(|tx| {
        for (index, field, extra) in [
            ("idx_docs_recent", RECENT_TIME, String::new()),
            ("idx_docs_last_read", LAST_READ_TIME,
             format!(" AND d.last_opened_at IS NOT NULL AND {LAST_READ_TIME} IS NOT NULL")),
        ] {
            let query = format!(
                "EXPLAIN QUERY PLAN SELECT d.id,p.page_no FROM documents d
                 LEFT JOIN reading_progress p ON p.document_id=d.id WHERE d.deleted_at IS NULL{extra}
                 ORDER BY {field} DESC,d.id DESC LIMIT 100"
            );
            let mut stmt = tx.prepare(&query).unwrap();
            let plans: Vec<String> = stmt.query_map([], |r| r.get(3)).unwrap()
                .collect::<Result<_,_>>().unwrap();
            assert!(plans.iter().any(|p| p.contains(index)), "{plans:?}");
            assert!(!plans.iter().any(|p| p.contains("TEMP B-TREE")), "{plans:?}");
        }
        Ok(())
    }).unwrap();
}
