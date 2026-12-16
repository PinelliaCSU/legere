//! A request can arrive between a filesystem rename and the next watcher scan.
//! Bind both IPC and PDF delivery to the book, even if the path still exists.
use super::*;
use crate::{
    commands::library::document_source,
    db::{
        repo::{LibraryRootRepo, SqlRepos},
        Db,
    },
    library::scan::scan_root_with_now,
};
use std::{
    fs,
    io::{Seek, SeekFrom, Write},
    time::{SystemTime, UNIX_EPOCH},
};

struct Sandbox(PathBuf);

impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).expect("remove isolated test data");
    }
}

struct Fixture {
    state: AppState,
    root: i64,
    id: i64,
    path: PathBuf,
    _sandbox: Sandbox,
}

impl Fixture {
    fn new() -> Self {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let sandbox = Sandbox(
            std::env::temp_dir().join(format!("legere-identity-{}-{stamp}", std::process::id())),
        );
        let path = sandbox.0.join("books");
        fs::create_dir_all(&path).unwrap();
        fs::write(path.join("a.pdf"), b"first").unwrap();
        fs::write(path.join("b.pdf"), b"other").unwrap();
        let db = Db::open(&sandbox.0.join("isolated.db")).unwrap();
        let root = db
            .transaction(|c| SqlRepos.add(c, &path.to_string_lossy().replace('\\', "/"), "test"))
            .unwrap()
            .id;
        scan_root_with_now(&db, root, &path, i64::MAX).unwrap();
        let id = db
            .with_read(|c| {
                Ok(c.query_row(
                    "SELECT id FROM documents WHERE file_name='a.pdf'",
                    [],
                    |r| r.get(0),
                )
                .unwrap())
            })
            .unwrap();
        let state = AppState::new(sandbox.0.clone());
        state.install_db(db);
        Self {
            state,
            root,
            id,
            path,
            _sandbox: sandbox,
        }
    }
    fn refresh(&self) {
        scan_root_with_now(&self.state.db().unwrap(), self.root, &self.path, i64::MAX).unwrap();
    }
    fn url(&self) -> Result<String, ApiError> {
        Ok(document_source(self.state.db()?.as_ref(), self.id)?.url)
    }
    fn fetch(&self, method: &str, url: &str, range: Option<&str>) -> Response<Vec<u8>> {
        let mut req = Request::builder().method(method).uri(url);
        if let Some(r) = range {
            req = req.header("range", r);
        }
        serve(&self.state, req.body(Vec::new()).unwrap()).0
    }
    fn swap(&self) {
        let p = &self.path;
        fs::rename(p.join("a.pdf"), p.join("tmp")).unwrap();
        fs::rename(p.join("b.pdf"), p.join("a.pdf")).unwrap();
        fs::rename(p.join("tmp"), p.join("b.pdf")).unwrap();
    }
}

#[test]
fn command_waits_for_reconciliation_after_a_swap() {
    let f = Fixture::new();
    let original = f.url().unwrap();
    f.swap();
    let err = f.url().unwrap_err();
    assert_eq!(err.code, ApiErrorCode::Busy);
    assert!(err.retriable);
    f.refresh();
    let next = f.url().unwrap();
    assert_ne!(original, next);
    assert_eq!(f.fetch("GET", &next, None).body(), b"first");
}

#[test]
fn swapped_objects_are_never_served_to_the_previous_id() {
    let f = Fixture::new();
    let original = f.url().unwrap();
    assert_eq!(f.fetch("GET", &original, None).body(), b"first");
    f.swap();
    for (method, range) in [("GET", Some("bytes=0-2")), ("HEAD", None), ("GET", None)] {
        let blocked = f.fetch(method, &original, range);
        assert_eq!(blocked.status(), 409);
        assert!(blocked.headers().get(ETAG).is_none());
        assert_ne!(blocked.body(), b"other");
        if method == "HEAD" {
            assert!(blocked.body().is_empty());
        }
    }
    f.refresh();
    assert_eq!(f.fetch("GET", &original, None).status(), 404);
    assert_eq!(f.fetch("GET", &f.url().unwrap(), None).body(), b"first");
}

#[test]
fn an_evicted_source_cannot_read_a_different_file_on_reopen() {
    let f = Fixture::new();
    let cache = &f.state.pdf_cache;
    let source = cache.source_at(f.id, f.path.join("a.pdf")).unwrap();
    cache.invalidate(f.id);
    f.swap();
    assert!(cache.read(&source, 0, 5).is_err());
    assert_eq!(cache.retained(), (0, 0));
}

#[test]
fn removed_and_replaced_path_with_identical_size_and_mtime() {
    let f = Fixture::new();
    let original = f.url().unwrap();
    let path = f.path.join("a.pdf");
    let mtime = path.metadata().unwrap().modified().unwrap();
    assert_eq!(f.fetch("GET", &original, None).status(), 200);
    fs::rename(&path, f.path.join("old.bak")).unwrap();
    assert_eq!(f.fetch("GET", &original, None).status(), 410);
    assert_eq!(f.url().unwrap_err().code, ApiErrorCode::NotFound);
    fs::write(&path, b"third").unwrap();
    fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    assert_eq!(f.fetch("GET", &original, None).status(), 409);
    assert_eq!(f.url().unwrap_err().code, ApiErrorCode::Busy);
    f.refresh();
    assert_eq!(f.fetch("GET", &f.url().unwrap(), None).body(), b"third");
}

#[test]
fn in_place_revision_keeps_access_and_changes_etag_for_large_ranges() {
    let f = Fixture::new();
    let original = f.url().unwrap();
    let first = f.fetch("GET", &original, None);
    assert_eq!(first.status(), 200);
    assert_eq!(first.body(), b"first");
    let path = f.path.join("a.pdf");
    let size = 33 * 1024 * 1024;
    let mut file = fs::OpenOptions::new().write(true).open(path).unwrap();
    file.set_len(size).unwrap();
    file.seek(SeekFrom::End(-3)).unwrap();
    file.write_all(b"end").unwrap();
    drop(file);
    let src = document_source(&f.state.db().unwrap(), f.id).unwrap();
    assert_eq!(src.size_bytes, size as i64);
    let last = f.fetch("GET", &src.url, Some("bytes=-3"));
    assert_eq!(last.status(), 206);
    assert_eq!(last.body(), b"end");
    assert_ne!(first.headers()[ETAG], last.headers()[ETAG]);
    assert_eq!(
        last.headers()["content-range"],
        format!("bytes {}-{}/{}", size - 3, size - 1, size)
    );
}

#[test]
fn legacy_null_identity_can_open_prior_to_first_scan() {
    let f = Fixture::new();
    f.state
        .db()
        .unwrap()
        .transaction(|c| {
            c.execute(
                "UPDATE documents SET file_identity=NULL WHERE id=?1",
                [f.id],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
    assert_eq!(f.fetch("GET", &f.url().unwrap(), None).body(), b"first");
    f.refresh();
    assert_eq!(f.fetch("GET", &f.url().unwrap(), None).body(), b"first");
}
