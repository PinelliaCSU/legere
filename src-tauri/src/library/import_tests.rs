//! Exercises the production filesystem scanner, durable queue, extractor,
//! search, protocol responder and reading state on two isolated PDF libraries.
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    process::Command,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::json;
use tauri::http::Request;

use super::scan::{clock_ms, scan_incremental, scan_root};
use crate::{
    commands::library::document_source,
    contracts::dto::{
        DirectoryQuery, DocumentQuery, DocumentSort, GlobalSearchParams, ProgressDto, ReadMode,
        SearchMode, SortOrder, TextState,
    },
    db::{
        catalog, integrity,
        repo::{BookmarkRepo, DocumentRepo, LibraryRootRepo, ProgressRepo, SettingsRepo, SqlRepos},
        Db,
    },
    jobs::drain_queue,
    protocol::serve::serve,
    search::{search_count, search_global},
    state::AppState,
};

struct Fixture(PathBuf);

impl Fixture {
    fn new(n: usize) -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base =
            std::env::temp_dir().join(format!("legere-import-{}-{nonce}", std::process::id()));
        std::fs::create_dir(&base).unwrap();
        let fixture = Self(base);
        let mut python = Command::new(if cfg!(windows) { "py" } else { "python3" });
        if cfg!(windows) {
            python.arg("-3");
        }
        let script =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/rebuild/make-fixtures.py");
        let status = python
            .arg(script)
            .arg("--out")
            .arg(fixture.0.join("input"))
            .arg("--books")
            .arg(n.to_string())
            .status()
            .expect("Python 3");
        assert!(status.success());
        fixture
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).expect("清理本次新建的隔离测试目录");
    }
}

fn add(db: &Db, path: &Path, name: &str) -> i64 {
    db.transaction(|conn| SqlRepos.add(conn, &path.to_string_lossy().replace('\\', "/"), name))
        .unwrap()
        .id
}

fn search(text: &str) -> GlobalSearchParams {
    GlobalSearchParams {
        query: text.to_owned(),
        mode: SearchMode::Phrase,
        root_ids: None,
        hits_per_document: 3,
        document_offset: 0,
        document_limit: 50,
    }
}

fn queued(db: &Db) -> i64 {
    db.with_read(|conn| {
        Ok(conn
            .query_row(
                "SELECT COUNT(*) FROM indexing_jobs WHERE state IN ('running','queued')",
                [],
                |row| row.get(0),
            )
            .unwrap())
    })
    .unwrap()
}

fn verify_state(db: &Db, n: i64) {
    let integrity = integrity::check(db).unwrap();
    assert_eq!(
        (
            integrity.fts_rows,
            integrity.page_text_rows,
            integrity.orphan_pages
        ),
        (n, n, 0)
    );
    assert!(integrity.mislabeled_documents.is_empty());
    let count = search_count(db, &search("COMMONMARK")).unwrap();
    assert_eq!((count.documents, count.pages), (n, n));
    assert_eq!(queued(db), 0);
}

fn run_import(n: usize) {
    if std::env::var_os("LEGERE_IMPORT_PROFILE").is_some() {
        let _ = tracing_subscriber::fmt()
            .with_env_filter("legere_lib::library::scan=debug")
            .with_ansi(false)
            .without_time()
            .try_init();
    }
    let fixture = Fixture::new(n);
    let a = fixture.0.join("input/library-a");
    let b = fixture.0.join("input/library-b");
    let path = fixture.0.join("db/app.db");
    let state = AppState::new(fixture.0.join("db"));
    state.install_db(Db::open(&path).unwrap());
    let db = state.db().unwrap();

    // B first, then A as a single incremental scan, including a duplicate relative path.
    let b_id = add(&db, &b, "B");
    assert_eq!(scan_root(&db, b_id, &b).unwrap().added, 3);
    assert_eq!(queued(&db), 3);
    assert_eq!(drain_queue(&db).unwrap(), 3);
    verify_state(&db, 3);
    let b_first = search_global(&db, &search("LIBB0001")).unwrap();
    assert_eq!(b_first.total_documents, 1);
    let b_doc = &b_first.items[0].document;
    assert_eq!(b_doc.library_root_id, b_id);
    let a_id = add(&db, &a, "A");
    let mut batches = Vec::new();
    let scan = Instant::now();
    let first =
        scan_incremental(&db, a_id, &a, clock_ms(), |batch| batches.push(batch.len())).unwrap();
    let scan_us = scan.elapsed().as_micros() as u64;
    assert_eq!(
        (first.added, first.scanned, first.removed, first.settling),
        (n, n, 0, 0)
    );
    assert_eq!(batches.iter().sum::<usize>(), n);
    assert!(batches.iter().all(|&len| len <= 64));
    assert_eq!(first.changed_ids.iter().collect::<HashSet<_>>().len(), n);
    assert_eq!(queued(&db), n as i64);
    let repeated = Instant::now();
    for _ in 0..3 {
        assert!(scan_root(&db, a_id, &a).unwrap().changed_ids.is_empty());
    }
    let repeat_us = repeated.elapsed().as_micros() as u64;
    assert_eq!(queued(&db), n as i64);

    let total = (n + 3) as i64;
    let start = Instant::now();
    assert_eq!(drain_queue(&db).unwrap(), n + 3);
    let index_ms = start.elapsed().as_millis() as u64;
    verify_state(&db, total);
    let all = search("COMMONMARK");
    let mut pages = HashSet::new();
    let mut snapshot = None;
    for offset in (0..total).step_by(all.document_limit as usize) {
        let mut params = all.clone();
        params.document_offset = offset;
        let result = search_global(&db, &params).unwrap();
        assert_eq!(result.total_documents, total);
        assert_eq!(
            result.snapshot,
            *snapshot.get_or_insert_with(|| result.snapshot.clone())
        );
        for hit in result.items {
            assert_eq!(hit.document.text_state, TextState::Indexed);
            assert_eq!((hit.hit_count, hit.hits[0].page_no), (1, 1));
            assert!(pages.insert(hit.document.id));
        }
    }
    assert_eq!(pages.len(), n + 3);
    let a_first = search_global(&db, &search("LIBA0001")).unwrap();
    assert_eq!(a_first.total_documents, 1);
    assert_ne!(a_first.items[0].document.id, b_doc.id);
    assert_eq!(a_first.items[0].document.rel_path, b_doc.rel_path);
    let mut scope = all;
    scope.root_ids = Some(vec![a_id]);
    assert_eq!(search_count(&db, &scope).unwrap().documents, n as i64);
    scope.root_ids = Some(vec![b_id]);
    assert_eq!(search_count(&db, &scope).unwrap().documents, 3);
    assert_eq!(search_global(&db, &scope).unwrap().total_documents, 3);

    let start = Instant::now();
    let roots = catalog::directory(
        &db,
        &DirectoryQuery {
            root_id: None,
            path: String::new(),
            limit: 50,
            offset: 0,
        },
    )
    .unwrap();
    assert_eq!((roots.documents, roots.total), (total, 2));
    let folders = catalog::directory(
        &db,
        &DirectoryQuery {
            root_id: Some(a_id),
            path: String::new(),
            limit: 50,
            offset: 0,
        },
    )
    .unwrap();
    assert_eq!(folders.items.len(), n.div_ceil(100));
    assert_eq!(
        folders.items.iter().map(|f| f.doc_count).sum::<i64>(),
        n as i64
    );
    let folder = folders.items.last().unwrap();
    assert_eq!(folder.path, format!("shelf-{:02}", n.div_ceil(100)));
    let mut query = DocumentQuery {
        text: None,
        root_ids: Some(vec![a_id]),
        folder: None,
        file_type: None,
        text_states: Some(vec![TextState::Indexed]),
        sort: DocumentSort::Name,
        order: SortOrder::Asc,
        limit: 100,
        offset: 0,
    };
    let mut listed = HashSet::new();
    for offset in (0..n).step_by(100) {
        query.offset = offset as i64;
        let result = catalog::snapshot(&db, |c| catalog::list(c, &query)).unwrap();
        assert_eq!(result.total, n as i64);
        for doc in result.items {
            assert!(listed.insert(doc.id));
            assert!(pages.contains(&doc.id));
        }
    }
    assert_eq!(listed.len(), n);
    query.offset = 0;
    query.folder = Some(folder.path.clone());
    query.text = Some(format!("book-{n:04}"));
    let tail = catalog::snapshot(&db, |c| catalog::list(c, &query)).unwrap();
    assert_eq!(tail.total, 1);
    let last = &tail.items[0];
    assert_eq!(last.file_name, format!("book-{n:04}.pdf"));
    let list_us = start.elapsed().as_micros() as u64;
    let tail_token = format!("LIBA{n:04}");
    let result = search_global(&db, &search(&tail_token)).unwrap();
    assert_eq!(result.total_documents, 1);
    assert_eq!(result.items[0].document.id, last.id);
    assert!(result.items[0].hits[0].snippet.contains(&tail_token));

    // Resolve through the actual protocol responder and parse exactly those bytes.
    let source = document_source(&db, last.id).unwrap();
    assert_eq!(source.page_count, Some(1));
    assert!(source.url.contains("&rev="));
    let get = || Request::get(&source.url).body(Vec::new()).unwrap();
    let (response, _) = serve(&state, get());
    assert_eq!(response.status(), 200);
    assert_eq!(response.body().len(), source.size_bytes as usize);
    assert_eq!(
        response.body(),
        &std::fs::read(a.join(&last.rel_path)).unwrap()
    );
    let pdf = lopdf::Document::load_mem(response.body()).unwrap();
    assert_eq!(pdf.get_pages().len(), 1);
    assert!(pdf.extract_text(&[1]).unwrap().contains(&tail_token));

    let id = last.id;
    db.transaction(|c| {
        SqlRepos.upsert(
            c,
            &ProgressDto {
                document_id: id,
                page_no: 1,
                scroll_ratio: 0.625,
                zoom: 1.25,
                mode: ReadMode::Continuous,
                updated_at: "2026-12-01T00:00:01.001Z".into(),
            },
        )?;
        SqlRepos.create(c, id, 1, "末本书签", None, None)?;
        SqlRepos.set(c, "reader.lastDocumentId", &id.to_string())
    })
    .unwrap();
    // Reopen and verify persistence without relying on an in-memory model.
    let reopened = Db::open(&path).unwrap();
    let resume = catalog::resume(&reopened).unwrap();
    assert_eq!(resume.active_document_id, Some(id));
    assert_eq!(resume.latest.unwrap().id, id);
    reopened
        .with_read(|c| {
            let p = ProgressRepo::get(&SqlRepos, c, id)?.unwrap();
            assert_eq!((p.page_no, p.scroll_ratio, p.zoom), (1, 0.625, 1.25));
            assert_eq!(BookmarkRepo::list(&SqlRepos, c, id)?[0].title, "末本书签");
            assert_eq!(SqlRepos.reading_history(c, b_doc.id)?[0].id, id);
            Ok(())
        })
        .unwrap();
    let delete = Instant::now();
    db.transaction(|c| SqlRepos.remove(c, a_id)).unwrap();
    let remove_ms = delete.elapsed().as_millis() as u64;
    assert_eq!(serve(&state, get()).0.status(), 404);
    assert!(document_source(&db, id).is_err());
    assert!(a.join(&last.rel_path).is_file());
    assert!(catalog::resume(&db).unwrap().active_document_id.is_none());
    verify_state(&db, 3);
    assert_eq!(
        search_global(&db, &search("LIBB0001")).unwrap().items[0]
            .document
            .id,
        b_doc.id
    );
    assert_eq!(
        search_global(&db, &search(&tail_token))
            .unwrap()
            .total_documents,
        0
    );
    println!(
        "LEGERE_IMPORT_BENCH {}",
        json!({
            "version": env!("CARGO_PKG_VERSION"), "books_a": n, "books_b": 3,
            "queue_a": first.changed_ids.len(), "batches_a": batches.len(),
            "scan_a_us": scan_us, "repeat_scan_a_3_us": repeat_us, "index_a_ms": index_ms,
            "directory_all_pages_and_filter_us": list_us, "commonmark": pages.len(),
            "listed_a": listed.len(), "last": tail_token, "opened": true, "resume": true,
            "remove_a_ms": remove_ms, "remaining": 3,
        })
    );
}

#[test]
#[ignore = "Python 3, 204 PDFs and isolated SQLite database"]
fn import_201() {
    run_import(201);
}

#[test]
#[ignore = "Python 3, 2004 PDFs and isolated SQLite database"]
fn import_2001() {
    run_import(2001);
}
