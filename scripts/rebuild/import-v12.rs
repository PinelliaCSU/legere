//! Historical control only. Put this file in the isolated v1.2 src-tauri/tests/
//! directory as import_v12.rs. No change to the archived production code.
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use legere_lib::{
    contracts::dto::{GlobalSearchParams, SearchMode},
    db::{
        repo::{DocumentRepo, LibraryRootRepo, SqlRepos},
        Db,
    },
    index::{abs_path_of, index_document},
    jobs::IndexService,
    library::scan_root,
    search::search_count,
};
use serde_json::json;

struct Workspace(PathBuf);
impl Drop for Workspace {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

fn measure(n: usize) -> bool {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("legere-control-{}-{nonce}", std::process::id()));
    std::fs::create_dir(&base).unwrap();
    let work = Workspace(base);
    let mut python = Command::new(if cfg!(windows) { "py" } else { "python3" });
    if cfg!(windows) {
        python.arg("-3");
    }
    let output = work.0.join("input");
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/rebuild/make-fixtures.py");
    assert!(python
        .arg(script)
        .arg("--out")
        .arg(&output)
        .arg("--books")
        .arg(n.to_string())
        .status()
        .unwrap()
        .success());
    let db = Db::open(&work.0.join("db/control.db")).unwrap();
    let add = |path: &Path, label: &str| {
        db.with_write(|conn| SqlRepos.add(conn, &path.to_string_lossy().replace('\\', "/"), label))
            .unwrap()
            .id
    };
    // The old AppShell sent one index_enqueue for each document_recent(200).
    // Run the actual queue's enqueue and synchronously invoke the production
    // writer for exactly those ids, without a WebView or fake completion events.
    let submit = || {
        let queue = IndexService::new();
        let recent = db.with_read(|c| SqlRepos.list_recent(c, 200)).unwrap();
        for doc in &recent {
            queue.enqueue(doc.id, 0);
        }
        assert_eq!(queue.status().queued, recent.len() as i64);
        recent
    };
    let index = |id| {
        index_document(&db, id, Path::new(&abs_path_of(&db, id).unwrap())).unwrap();
    };
    let b = output.join("library-b");
    let b_id = add(&b, "B");
    assert_eq!(scan_root(&db, b_id, &b).unwrap().added, 3);
    for doc in submit() {
        index(doc.id);
    }
    let a = output.join("library-a");
    let a_id = add(&a, "A");
    let start = Instant::now();
    assert_eq!(scan_root(&db, a_id, &a).unwrap().added, n);
    let jobs = submit();
    let scan_us = start.elapsed().as_micros() as u64;
    let queued_a = jobs
        .iter()
        .filter(|doc| doc.library_root_id == a_id)
        .count();
    let start = Instant::now();
    for doc in jobs {
        index(doc.id);
    }
    let index_ms = start.elapsed().as_millis() as u64;
    let count = |text: &str| {
        search_count(
            &db,
            &GlobalSearchParams {
                query: text.to_owned(),
                mode: SearchMode::Phrase,
                root_ids: None,
                hits_per_document: 3,
                document_offset: 0,
                document_limit: 20,
            },
        )
        .unwrap()
        .documents
    };
    let common = count("COMMONMARK");
    let last = count(&format!("LIBA{n:04}"));
    let mut listed = Vec::new();
    for offset in (0..2000).step_by(200) {
        let page = db
            .with_read(|conn| SqlRepos.list_filtered(conn, None, "name", "asc", offset, 200))
            .unwrap();
        listed.extend(page.items);
        if listed.len() >= page.total as usize {
            break;
        }
    }
    let listed_a = listed
        .iter()
        .filter(|doc| doc.library_root_id == a_id)
        .count();
    println!(
        "LEGERE_IMPORT_BENCH {}",
        json!({
            "version":env!("CARGO_PKG_VERSION"),"books_a":n,"books_b":3,
            "scan_a_us":scan_us,"queue_a":queued_a,"index_a_ms":index_ms,
            "commonmark":common,"last_token_matches":last,"listed_a":listed_a,
            "default_list_visible":listed.len().min(500)
        })
    );
    common == (n + 3) as i64 && queued_a == n && listed_a == n && last == 1
}

#[test]
#[ignore = "Historical v1.2 control; failure is expected and reported"]
fn full_import_control() {
    let small = measure(201);
    let large = measure(2001);
    assert!(
        small && large,
        "v1.2 did not submit or list all imported books"
    );
}
