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
