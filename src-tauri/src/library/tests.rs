// M04 测试：diff 四分支 + 端到端扫描（新增/变更/删除/复活）。

use std::path::Path;

use super::scan::{diff, scan_root_with_now, FoundFile};
use crate::db::repo::{path_key, DocumentRepo, LibraryRootRepo, SqlRepos};
use crate::db::Db;

mod identity;

fn f(rel: &str, size: i64, mtime: i64) -> FoundFile {
    FoundFile {
        rel_path: rel.to_string(),
        abs_path: format!("C:/lib/{rel}"),
        size_bytes: size,
        mtime_ms: mtime,
        identity: rel.to_string(),
    }
}

fn fact(id: i64, rel: &str, size: i64, mtime: i64, deleted: bool) -> crate::db::repo::DocFact {
    crate::db::repo::DocFact {
        id,
        rel_path: rel.to_string(),
        rel_path_key: path_key(rel),
        abs_path: format!("C:/lib/{rel}"),
        size_bytes: size,
        mtime_ms: mtime,
        file_identity: Some(rel.to_string()),
        deleted_at: if deleted {
            Some("2026-01-01T00:00:00Z".into())
        } else {
            None
        },
    }
}

#[test]
fn diff_detects_insert() {
    let d = diff(&[], &[f("a.pdf", 10, 1), f("sub/b.pdf", 20, 2)]);
    assert_eq!(d.insert.len(), 2);
    assert!(d.update.is_empty() && d.remove.is_empty() && d.revive.is_empty());
}

#[test]
fn diff_ignores_unchanged() {
    let d = diff(&[fact(1, "a.pdf", 10, 1, false)], &[f("a.pdf", 10, 1)]);
    assert!(d.insert.is_empty() && d.update.is_empty() && d.remove.is_empty());
}

#[test]
fn diff_detects_size_or_mtime_change() {
    let d = diff(
        &[fact(1, "a.pdf", 10, 1, false)],
        &[f("a.pdf", 11, 1), f("b.pdf", 5, 2)],
    );
    assert_eq!(d.update.len(), 1);
    assert_eq!(d.update[0].0, 1);
    assert_eq!(d.insert.len(), 1);
}

#[test]
fn diff_revives_soft_deleted_and_removes_missing() {
    let existing = vec![
        fact(1, "gone.pdf", 10, 1, false),
        fact(2, "back.pdf", 10, 1, true),
    ];
    let d = diff(&existing, &[f("back.pdf", 10, 1)]);
    assert_eq!(d.revive.len(), 1);
    assert_eq!(d.revive[0].0, 2);
    assert_eq!(d.remove, vec![1]);
}

struct TestDir(std::path::PathBuf);

impl std::ops::Deref for TestDir {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).expect("清理隔离测试目录");
    }
}

fn temp_dir(tag: &str) -> TestDir {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir =
        std::env::temp_dir().join(format!("legere-scan-{tag}-{}-{stamp}", std::process::id()));
    std::fs::create_dir(&dir).expect("创建测试目录");
    TestDir(dir)
}

fn write_pdf(dir: &Path, name: &str, body: &[u8]) {
    let path = dir.join(name);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).expect("创建子目录");
    }
    std::fs::write(path, body).expect("写测试文件");
}

// 用「未来时间」绕过 2s 半写保护：mtime 距今足够远。
fn far_future() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
        + 60_000
}

#[test]
fn far_future_files_settle_independently_across_roots_and_replacements() {
    use std::time::{Duration, SystemTime};

    let base = temp_dir("clock-skew");
    let db = Db::open(&base.join("isolated.db")).unwrap();
    let future = SystemTime::now() + Duration::from_secs(86_400);
    let create = |dir: &Path, name: &str| {
        write_pdf(dir, name, b"test");
        std::fs::File::options()
            .write(true)
            .open(dir.join(name))
            .unwrap()
            .set_modified(future)
            .unwrap();
    };
    let root = |name: &str| {
        let dir = base.join(name);
        create(&dir, "stable.pdf");
        let id = db
            .transaction(|c| SqlRepos.add(c, &dir.to_string_lossy().replace('\\', "/"), name))
            .unwrap()
            .id;
        (id, dir)
    };
    let (a, first) = root("first");
    let (b, second) = root("second");
    create(&first, "changed.pdf");
    let scan = |id, dir: &Path| super::scan::scan_root(&db, id, dir).unwrap();
    let pending = scan(a, &first);
    assert_eq!((pending.added, pending.settling), (0, 2));
    assert_eq!(pending.retry_in, Some(Duration::from_secs(2)));
    assert_eq!(scan(b, &second).settling, 1);
    std::thread::sleep(Duration::from_secs(2));

    // Change just the native identity, retaining both size and modification time.
    std::fs::rename(first.join("changed.pdf"), first.join("previous")).unwrap();
    create(&first, "changed.pdf");
    let partial = scan(a, &first);
    assert_eq!((partial.added, partial.settling), (1, 1));
    assert_eq!(scan(b, &second).added, 1);
    let stable = scan(b, &second);
    assert_eq!((stable.added, stable.updated, stable.settling), (0, 0, 0));
    assert_eq!(stable.retry_in, None);
    db.with_read(|c| {
        let records = SqlRepos.facts_by_root(c, a)?;
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].rel_path, "stable.pdf");
        Ok(())
    })
    .unwrap();
}

#[test]
fn scan_end_to_end_add_update_remove_revive() {
    let lib = temp_dir("lib");
    let data_dir = temp_dir("db");
    let db_path = data_dir.join("legere.db");
    let db = Db::open(&db_path).expect("打开测试库");
    let repos = SqlRepos;

    let root_id = db
        .with_write(|conn| {
            let root = repos.add(conn, &lib.to_string_lossy().replace('\\', "/"), "lib")?;
            Ok(root.id)
        })
        .expect("建库根");

    write_pdf(&lib, "a.pdf", b"%PDF-1.4 a");
    write_pdf(&lib, "sub/b.pdf", b"%PDF-1.4 b longer");
    write_pdf(&lib, "notes.log", b"ignored");

    let first = scan_root_with_now(&db, root_id, &lib, far_future()).expect("首次扫描");
    assert_eq!(first.scanned, 2, "只应收集 .pdf");
    assert_eq!(first.added, 2);

    write_pdf(&lib, "a.pdf", b"%PDF-1.4 a grows to a longer body");
    let second = scan_root_with_now(&db, root_id, &lib, far_future()).expect("二次扫描");
    assert_eq!(second.updated, 1, "内容变化应进入 update");
    assert_eq!(second.added, 0);

    std::fs::remove_file(lib.join("sub/b.pdf")).expect("删文件");
    let third = scan_root_with_now(&db, root_id, &lib, far_future()).expect("三次扫描");
    assert_eq!(third.removed, 1);
    let visible = db
        .with_write(|conn| repos.list_recent(conn, 10))
        .expect("列表");
    assert_eq!(visible.len(), 1, "软删除的文档不应出现在列表里");

    write_pdf(&lib, "sub/b.pdf", b"%PDF-1.4 b longer");
    let fourth = scan_root_with_now(&db, root_id, &lib, far_future()).expect("四次扫描");
    assert_eq!(fourth.revived, 1);
    assert_eq!(
        db.with_write(|conn| repos.list_recent(conn, 10))
            .expect("列表")
            .len(),
        2
    );
}

#[test]
fn document_url_shape_is_platform_correct() {
    let url = crate::commands::library::document_url_for(7, 1234);
    if cfg!(windows) {
        assert_eq!(url, "http://pdf.localhost/doc/7?v=1234");
    } else {
        assert_eq!(url, "pdf://localhost/doc/7?v=1234");
    }
}

fn scan_fixture(base: &Path) -> (Db, i64, std::path::PathBuf) {
    let lib = base.join("books");
    std::fs::create_dir(&lib).unwrap();
    let db = Db::open(&base.join("isolated.db")).unwrap();
    let root = db
        .with_write(|conn| SqlRepos.add(conn, &lib.to_string_lossy().replace('\\', "/"), "root"))
        .unwrap();
    (db, root.id, lib)
}

#[test]
fn settling_files_and_inaccessible_roots_are_not_deletions() {
    let base = temp_dir("settling");
    let (db, id, dir) = scan_fixture(&base);
    write_pdf(&dir, "recent.pdf", b"recent");
    assert_eq!(
        scan_root_with_now(&db, id, &dir, far_future())
            .unwrap()
            .added,
        1
    );
    let recent = scan_root_with_now(&db, id, &dir, 0).unwrap();
    assert_eq!(recent.removed, 0);
    let missing = dir.with_extension("unavailable");
    std::fs::rename(&dir, &missing).unwrap();
    assert!(scan_root_with_now(&db, id, &dir, far_future()).is_err());
    assert_eq!(
        db.with_read(|conn| SqlRepos.list_recent(conn, 20))
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn stale_watcher_cannot_overwrite_a_replaced_root() {
    let base = temp_dir("old-root");
    let (db, id, old_dir) = scan_fixture(&base);
    let new_dir = temp_dir("new-root");
    write_pdf(&old_dir, "old.pdf", b"old");
    write_pdf(&new_dir, "new.pdf", b"new");
    db.with_write(|conn| {
        SqlRepos.replace_path(conn, id, &new_dir.to_string_lossy().replace('\\', "/"))
    })
    .unwrap();
    let current = scan_root_with_now(&db, id, &new_dir, far_future()).unwrap();
    assert_eq!(current.added, 1);
    assert!(scan_root_with_now(&db, id, &old_dir, far_future()).is_err());
    let docs = db.with_read(|conn| SqlRepos.list_recent(conn, 20)).unwrap();
    assert_eq!(docs.len(), 1);
    assert_eq!(docs[0].file_name, "new.pdf");
}

#[test]
fn scans_register_only_changed_and_revived_documents_once() {
    let base = temp_dir("queue");
    let (db, id, dir) = scan_fixture(&base);
    let queued = || {
        db.with_read(|conn| {
            Ok(conn
                .query_row(
                    "SELECT COUNT(*) FROM indexing_jobs WHERE state = 'queued'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap())
        })
        .unwrap()
    };
    for book in 0..201 {
        write_pdf(&dir, &format!("{book:04}.pdf"), b"fixture");
    }
    assert_eq!(
        scan_root_with_now(&db, id, &dir, far_future())
            .unwrap()
            .added,
        201
    );
    assert_eq!(queued(), 201);
    let repeated = scan_root_with_now(&db, id, &dir, far_future()).unwrap();
    assert_eq!(
        repeated.added + repeated.updated + repeated.revived + repeated.removed,
        0
    );
    assert_eq!(queued(), 201);
    std::fs::remove_file(dir.join("0000.pdf")).unwrap();
    write_pdf(&dir, "0001.pdf", b"new content");
    let changed = scan_root_with_now(&db, id, &dir, far_future()).unwrap();
    assert_eq!((changed.removed, changed.updated), (1, 1));
    assert_eq!(queued(), 200);
    write_pdf(&dir, "0000.pdf", b"restored");
    assert_eq!(
        scan_root_with_now(&db, id, &dir, far_future())
            .unwrap()
            .revived,
        1
    );
    assert_eq!(queued(), 201);
}

#[test]
fn directory_pagination_preserves_literal_paths_counts_and_stable_order() {
    use crate::contracts::dto::{
        DirectoryQuery, DocumentQuery, DocumentSort, SortOrder, TextState,
    };
    use crate::db::catalog;
    let base = temp_dir("folders");
    let (db, id, dir) = scan_fixture(&base);
    // 53 subfolders, one direct file, and a sibling with the same prefix.
    let folder = "图书%_";
    for index in 0..53 {
        write_pdf(&dir, &format!("{folder}/A{index:02}/same.pdf"), b"x");
    }
    write_pdf(&dir, &format!("{folder}/a%_b.PDF"), b"x");
    write_pdf(&dir, &format!("{folder}extra/a%_b.pdf"), b"x");
    write_pdf(&dir, "front.pdf", b"x");
    assert_eq!(
        scan_root_with_now(&db, id, &dir, far_future())
            .unwrap()
            .added,
        56
    );
    let load = |path: &str, offset| {
        catalog::directory(
            &db,
            &DirectoryQuery {
                root_id: Some(id),
                path: path.to_owned(),
                offset,
                limit: 50,
            },
        )
        .unwrap()
    };
    let top = load("", 0);
    assert_eq!((top.total, top.documents), (2, 56));
    assert_eq!(top.items[0].name, folder);
    assert!(top.items[0].has_children);
    assert_eq!(top.items[0].doc_count, 54);
    let first = load(folder, 0);
    let last = load(folder, 50);
    let beyond = load(folder, 100);
    assert_eq!(
        (first.total, first.documents, first.items.len()),
        (53, 54, 50)
    );
    assert_eq!((last.total, last.documents, last.items.len()), (53, 54, 3));
    assert_eq!(last.items[2].path, format!("{folder}/A52"));
    assert!(!last.items[2].has_children);
    assert_eq!(
        (beyond.total, beyond.documents, beyond.items.len()),
        (53, 54, 0)
    );
    let leaf = load(&last.items[2].path, 0);
    assert_eq!((leaf.total, leaf.documents), (0, 1));
    let mut q = DocumentQuery {
        root_ids: Some(vec![id]),
        folder: Some(folder.to_string()),
        text: Some("%_".into()),
        file_type: None,
        text_states: Some(vec![TextState::Pending]),
        sort: DocumentSort::Name,
        order: SortOrder::Asc,
        offset: 0,
        limit: 20,
    };
    let list = |query: &DocumentQuery| catalog::snapshot(&db, |c| catalog::list(c, query)).unwrap();
    let filtered = list(&q);
    assert_eq!(filtered.total, 1);
    assert_eq!(filtered.items[0].file_name, "a%_b.PDF");
    q.text = Some("same".into());
    let mut ids = vec![];
    for offset in [0, 20, 40] {
        q.offset = offset;
        let page = list(&q);
        assert_eq!(page.total, 53);
        ids.extend(page.items.into_iter().map(|d| d.id));
    }
    assert_eq!(ids.len(), 53);
    assert!(ids.windows(2).all(|pair| pair[0] < pair[1]));
    q.text_states = Some(vec![TextState::Failed]);
    assert_eq!(list(&q).total, 0);
}

#[test]
fn same_size_and_mtime_replacement_invalidates_source_and_move_preserves_progress() {
    use crate::commands::library::document_source;
    use crate::contracts::dto::{ProgressDto, ReadMode};
    use crate::db::repo::{BookmarkRepo, ProgressRepo};
    let base = temp_dir("replace");
    let (db, root, dir) = scan_fixture(&base);
    let file = dir.join("a.pdf");
    write_pdf(&dir, "a.pdf", b"AAAA");
    let scan = || scan_root_with_now(&db, root, &dir, far_future()).unwrap();
    let id = scan().changed_ids[0];
    let original = document_source(&db, id).unwrap();
    db.transaction(|c| {
        SqlRepos.create(c, id, 7, "preserved", None, None)?;
        SqlRepos.upsert(
            c,
            &ProgressDto {
                document_id: id,
                page_no: 7,
                zoom: 1.25,
                mode: ReadMode::Single,
                scroll_ratio: 0.3,
                updated_at: "2026-01-01T00:01:00Z".into(),
            },
        )
    })
    .unwrap();
    let mtime = std::fs::metadata(&file).unwrap().modified().unwrap();
    let replacement = dir.join("replace.tmp");
    std::fs::write(&replacement, b"BBBB").unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&replacement)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    std::fs::rename(replacement, &file).unwrap();
    let changed = scan();
    assert_eq!((changed.updated, changed.changed_ids), (1, vec![id]));
    let new = document_source(&db, id).unwrap();
    assert_eq!(new.size_bytes, original.size_bytes);
    assert_eq!(new.url.split('&').next(), original.url.split('&').next());
    assert_ne!(new.url, original.url);
    db.transaction(|c| {
        c.execute(
            "UPDATE documents SET pdf_title='书名',pdf_author='Author',pdf_subject='Notes',
            pdf_creator='Creator',page_count=12,meta_state='ok' WHERE id=?1",
            [id],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    let shelf = dir.join("shelf");
    std::fs::create_dir(&shelf).unwrap();
    std::fs::rename(&file, shelf.join("b.pdf")).unwrap();
    let moved = scan();
    assert_eq!(
        (moved.added, moved.removed, moved.updated, moved.changed_ids),
        (0, 0, 1, vec![id])
    );
    assert!(scan().changed_ids.is_empty());
    db.with_read(|c| {
        assert_eq!(ProgressRepo::get(&SqlRepos, c, id)?.unwrap().page_no, 7);
        assert_eq!(BookmarkRepo::list(&SqlRepos, c, id)?[0].title, "preserved");
        let book = SqlRepos.get_detail(c, id)?;
        assert_eq!(book.rel_path, "shelf/b.pdf");
        assert_eq!(book.file_name, "b.pdf");
        assert_eq!(book.pdf_title.as_deref(), Some("书名"));
        assert_eq!(book.pdf_author.as_deref(), Some("Author"));
        assert_eq!(book.pdf_subject.as_deref(), Some("Notes"));
        assert_eq!(book.pdf_creator.as_deref(), Some("Creator"));
        assert_eq!(book.page_count, Some(12));
        let (live,source):(i64,String) = c.query_row(
            "SELECT COUNT(*),s.abs_path FROM indexing_jobs j JOIN job_sources s ON j.id=s.job_id
             WHERE j.document_id=?1 AND j.state='queued'",[id],|r|Ok((r.get(0)?,r.get(1)?)),
        ).unwrap();
        assert_eq!(live, 1);
        assert!(source.ends_with("/shelf/b.pdf"));
        Ok(())
    })
    .unwrap();
}

#[test]
fn replacement_rejects_duplicate_roots_cleans_old_jobs_and_preserves_same_folder() {
    use crate::commands::library::replace_root;
    use crate::db::repo::{insert_page_with_fts, BookmarkRepo, SettingsRepo};
    let base = temp_dir("actual-replace");
    let (db, old_id, old) = scan_fixture(&base);
    let other = base.join("second");
    let incoming = base.join("replacement");
    for dir in [&old, &other, &incoming] {
        write_pdf(dir, "same.pdf", b"new");
    }
    let normalize = |dir: &Path| dir.to_string_lossy().replace('\\', "/");
    let second = db
        .transaction(|conn| SqlRepos.add(conn, &normalize(&other), "second"))
        .unwrap()
        .id;
    let scan = |id, path: &Path| scan_root_with_now(&db, id, path, far_future()).unwrap();
    let original = scan(old_id, &old).changed_ids[0];
    let unaffected = scan(second, &other).changed_ids[0];
    db.transaction(|c| {
        insert_page_with_fts(c, original, 1, "original", "original")?;
        SqlRepos.create(c, original, 1, "remember", None, None)?;
        SqlRepos.set(c, "reader.lastDocumentId", &original.to_string())
    })
    .unwrap();
    assert!(replace_root(&db, old_id, &normalize(&other)).is_err());
    assert!(
        !replace_root(&db, old_id, &format!("{}/", normalize(&old)))
            .unwrap()
            .1
    );
    db.with_read(|c| {
        assert_eq!(
            BookmarkRepo::list(&SqlRepos, c, original)?[0].title,
            "remember"
        );
        Ok(())
    })
    .unwrap();
    assert!(replace_root(&db, old_id, &normalize(&incoming)).unwrap().1);
    let updated = scan(old_id, &incoming).changed_ids[0];
    assert!(updated > original && updated > unaffected);
    assert!(scan_root_with_now(&db, old_id, &old, far_future()).is_err());
    db.with_read(|c| {
        let ids = SqlRepos.ids_of_root(c, old_id)?;
        assert_eq!(ids, [updated]);
        assert_eq!(SqlRepos.ids_of_root(c, second)?, [unaffected]);
        let counts: (i64, i64, i64) = c
            .query_row(
                "SELECT (SELECT COUNT(*) FROM page_fts),(SELECT COUNT(*) FROM job_sources),
                    (SELECT COUNT(*) FROM indexing_jobs WHERE state='queued')",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .unwrap();
        assert_eq!(counts, (0, 2, 2));
        assert!(BookmarkRepo::list(&SqlRepos, c, original)?.is_empty());
        assert!(!SqlRepos.get_all(c)?.contains_key("reader.lastDocumentId"));
        Ok(())
    })
    .unwrap();
    assert!(old.join("same.pdf").is_file());
}

#[test]
#[ignore = "Synthetic 100k-document catalog on disk, no PDFs or indexing"]
fn catalog_100k() {
    use crate::contracts::dto::{DirectoryQuery, DocumentQuery, DocumentSort, SortOrder};
    use crate::db::catalog;
    use std::time::Instant;
    let base = temp_dir("catalog");
    let db = Db::open(&base.join("catalog.db")).unwrap();
    db.transaction(|conn| {
        SqlRepos.add(conn, "/fixture/a", "A")?;
        SqlRepos.add(conn, "/fixture/b", "B")?;
        conn.execute_batch(
            "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<100000),
             books AS (SELECT n, CASE WHEN n<=80000 THEN 1 ELSE 2 END AS root_id,
                 printf('shelf-%04d/book-%06d.pdf', (n-1)/100, n) AS path,
                 printf('book-%06d.pdf',n) AS name FROM seq)
             INSERT INTO documents(id,library_root_id,rel_path,rel_path_key,abs_path,abs_path_key,
                file_name,size_bytes,mtime_ms,created_at,updated_at)
             SELECT n, root_id,path,path,'/fixture/'||path,'/fixture/'||path,name,n,0,
                    '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z' FROM books;
             UPDATE documents SET last_opened_at='2026-01-02T00:00:00Z' WHERE id=99999;",
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    fn measure(mut read: impl FnMut()) -> Vec<u64> {
        (0..11)
            .map(|_| {
                let started = Instant::now();
                read();
                started.elapsed().as_micros() as u64
            })
            .collect()
    }
    let all = DocumentQuery {
        root_ids: None,
        folder: None,
        text: None,
        file_type: None,
        text_states: None,
        sort: DocumentSort::Name,
        order: SortOrder::Asc,
        offset: 0,
        limit: 100,
    };
    let page = |query: DocumentQuery, total: i64, first: i64| {
        measure(|| {
            let p = catalog::snapshot(&db, |c| catalog::list(c, &query)).unwrap();
            assert_eq!((p.total, p.items[0].id), (total, first));
        })
    };
    let home = measure(|| {
        let recent = db.with_read(|c| SqlRepos.list_recent(c, 100)).unwrap();
        assert_eq!(recent.len(), 100);
        assert_eq!(recent[0].id, 99999);
        assert_eq!(catalog::resume(&db).unwrap().latest.unwrap().id, 99999);
    });
    let roots = measure(|| {
        let rows = catalog::directory(
            &db,
            &DirectoryQuery {
                root_id: None,
                path: String::new(),
                offset: 0,
                limit: 50,
            },
        )
        .unwrap();
        assert_eq!((rows.documents, rows.total), (100000, 2));
    });
    let folders = measure(|| {
        let rows = catalog::directory(
            &db,
            &DirectoryQuery {
                root_id: Some(1),
                path: String::new(),
                offset: 750,
                limit: 50,
            },
        )
        .unwrap();
        assert_eq!(
            (rows.documents, rows.total, rows.items.len()),
            (80000, 800, 50)
        );
        assert_eq!(rows.items[49].path, "shelf-0799");
    });
    let first = page(all.clone(), 100000, 1);
    let last = page(
        DocumentQuery {
            offset: 99900,
            ..all.clone()
        },
        100000,
        99901,
    );
    let scoped = page(
        DocumentQuery {
            root_ids: Some(vec![1]),
            offset: 79900,
            ..all.clone()
        },
        80000,
        79901,
    );
    let folder = page(
        DocumentQuery {
            root_ids: Some(vec![1]),
            folder: Some("shelf-0799".into()),
            ..all.clone()
        },
        100,
        79901,
    );
    let filtered = page(
        DocumentQuery {
            text: Some("book-100000".into()),
            ..all
        },
        1,
        100000,
    );
    println!(
        "LEGERE_CATALOG_BENCH {}",
        serde_json::json!({
            "books":100000,"unit":"us","home":home,"roots":roots,"folders":folders,"first":first,
            "last":last,"scoped":scoped,"folder":folder,"filtered":filtered
        })
    );
}

#[test]
fn overlapping_scans_share_one_transactional_queue_and_retry_failed_inserts() {
    let base = temp_dir("atomic");
    let (db, id, dir) = scan_fixture(&base);
    write_pdf(&dir, "a.pdf", b"1");
    db.with_write(|c| {
        c.execute_batch(
            "CREATE TRIGGER reject_job BEFORE INSERT ON indexing_jobs
                        BEGIN SELECT RAISE(ABORT, 'injected queue failure'); END;",
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    assert!(scan_root_with_now(&db, id, &dir, far_future()).is_err());
    db.with_write(|c| {
        assert!(SqlRepos.facts_by_root(c, id)?.is_empty());
        c.execute_batch("DROP TRIGGER reject_job").unwrap();
        Ok(())
    })
    .unwrap();
    std::thread::scope(|scope| {
        let scan = || scan_root_with_now(&db, id, &dir, far_future()).unwrap();
        let callers = (0..8).map(|_| scope.spawn(scan)).collect::<Vec<_>>();
        let added: usize = callers
            .into_iter()
            .map(|worker| worker.join().unwrap().added)
            .sum();
        assert_eq!(added, 1);
    });
    db.with_read(|c| {
        let n: i64 = c
            .query_row("SELECT COUNT(*) FROM indexing_jobs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
        Ok(())
    })
    .unwrap();
}

#[test]
fn markdown_inventory_and_read_use_registered_document() {
    let base = temp_dir("md");
    let (db, root_id, lib) = scan_fixture(&base);
    let source = "# 标题\r\n\r\n**中文**\r\n";
    write_pdf(&lib, "notes.MD", source.as_bytes());
    write_pdf(&lib, "ignored.html", b"not supported");
    let result = scan_root_with_now(&db, root_id, &lib, far_future()).unwrap();
    assert_eq!(result.added, 1);
    let docs = db.with_read(|conn| SqlRepos.list_recent(conn, 10)).unwrap();
    assert_eq!(docs.len(), 1);
    assert_eq!(docs[0].file_name, "notes.MD");
    let pages = crate::commands::library::read_text_document(&db, docs[0].id).unwrap();
    assert_eq!(pages, vec!["# 标题\n\n**中文**\n"]);
}

#[test]
fn txt_inventory_and_read_use_registered_document() {
    let base = temp_dir("txt");
    let (db, root_id, lib) = scan_fixture(&base);
    let source = "第一行\r\n第二行🙂";
    write_pdf(&lib, "notes.TXT", source.as_bytes());
    write_pdf(&lib, "ignored.log", b"not supported");
    let result = scan_root_with_now(&db, root_id, &lib, far_future()).unwrap();
    assert_eq!(result.added, 1);
    let docs = db.with_read(|conn| SqlRepos.list_recent(conn, 10)).unwrap();
    assert_eq!(docs.len(), 1);
    assert_eq!(docs[0].file_name, "notes.TXT");
    let pages = crate::commands::library::read_text_document(&db, docs[0].id).unwrap();
    assert_eq!(pages, vec!["第一行\n第二行🙂"]);
}
