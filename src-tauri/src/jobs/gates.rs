//! Exercise the extraction/transaction boundaries of the real worker against a WAL file.
//! A blocked worker cannot strand the test process: both sides use bounded waits.
use std::cell::RefCell;
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::commands::{library::document_source, misc::save_progress};
use crate::contracts::dto::{GlobalSearchParams, ProgressDto, ReadMode, SearchMode};
use crate::db::repo::{
    insert_page_with_fts, DocumentRepo, LibraryRootRepo, NewDocument, ProgressRepo, SqlRepos,
};
use crate::db::Db;
use crate::error::ApiError;
use crate::search::search_global;
use crate::state::AppState;

const WATCHDOG: Duration = Duration::from_secs(10);
const TIMEOUT: Duration = Duration::from_secs(2);
type Probe = Box<dyn FnMut(&str)>;
thread_local! {
    static PROBE: RefCell<Option<Probe>> = const { RefCell::new(None) };
}

pub(crate) fn reach(stage: &str) {
    PROBE.with_borrow_mut(|f| {
        if let Some(callback) = f {
            callback(stage);
        }
    });
}

pub(crate) fn install(callback: impl FnMut(&str) + 'static) {
    PROBE.set(Some(Box::new(callback)));
}

fn query() -> GlobalSearchParams {
    GlobalSearchParams {
        query: "markword".into(),
        mode: SearchMode::Phrase,
        root_ids: None,
        hits_per_document: 3,
        document_offset: 0,
        document_limit: 20,
    }
}

fn progress(id: i64, page_no: i64) -> ProgressDto {
    ProgressDto {
        document_id: id,
        page_no,
        scroll_ratio: 0.0,
        zoom: 1.5,
        mode: ReadMode::Continuous,
        updated_at: "2026-01-01T00:00:00Z".into(),
    }
}

pub(crate) fn fixture() -> (Arc<AppState>, i64, i64) {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "legere-gate-{}-{}-{:?}",
        std::process::id(),
        stamp,
        thread::current().id()
    ));
    std::fs::create_dir(&dir).unwrap();
    let db = Db::open(&dir.join("legere.db")).unwrap();
    let (background, foreground) = db
        .with_write(|conn| {
            let root = SqlRepos.add(conn, dir.to_str().unwrap(), "fixture")?;
            let insert = |name: &str| {
                let path = dir.join(name);
                std::fs::write(&path, include_bytes!("../../assets/sample.pdf")).unwrap();
                let stat = path.metadata().unwrap();
                SqlRepos.insert_found(
                    conn,
                    NewDocument {
                        library_root_id: root.id,
                        rel_path: name,
                        abs_path: path.to_str().unwrap(),
                        file_name: name,
                        size_bytes: stat.len() as i64,
                        mtime_ms: stat
                            .modified()
                            .unwrap()
                            .duration_since(UNIX_EPOCH)
                            .unwrap()
                            .as_millis() as i64,
                    },
                )
            };
            let background = insert("background.pdf")?;
            let foreground = insert("foreground.pdf")?;
            // A rebuild must keep the committed text visible until its replacement is complete.
            insert_page_with_fts(conn, background, 1, "markword", "markword")?;
            SqlRepos.upsert(conn, &progress(foreground, 3))?;
            Ok((background, foreground))
        })
        .unwrap();
    // Do not mistake cold Jieba dictionary construction for lock contention.
    assert_eq!(search_global(&db, &query()).unwrap().total_documents, 1);
    let state = Arc::new(AppState::new(dir));
    state.install_db(db);
    (state, background, foreground)
}

pub(super) fn request(state: &AppState, id: i64, op: &str) -> Result<bool, ApiError> {
    state.with_db(|db| match op {
        "url" => {
            let source = document_source(db, id)?;
            assert_eq!(crate::protocol::parse_document_id(&source.url), Some(id));
            Ok(true)
        }
        "progress" => db.with_read(|conn| {
            assert!(matches!(
                ProgressRepo::get(&SqlRepos, conn, id)?.unwrap().page_no,
                3 | 4
            ));
            Ok(true)
        }),
        "search" => {
            let result = search_global(db, &query())?;
            Ok(result.total_documents == 1 && result.items[0].hits[0].snippet == "markword")
        }
        "save" => save_progress(db, &progress(id, 4)).map(|_| true),
        _ => unreachable!(),
    })
}

fn gate(stage: &'static str, expected: &[&str]) {
    let (state, background, foreground) = fixture();
    let (entered, blocked) = mpsc::channel();
    let (release, wait) = mpsc::channel();
    let index_state = state.clone();
    let worker = thread::spawn(move || {
        let mut first = true;
        install(move |at| {
            if at == stage && first {
                first = false;
                entered.send(()).unwrap();
                let _ = wait.recv_timeout(WATCHDOG);
            }
        });
        super::run_one(&index_state, background).unwrap();
    });
    blocked.recv_timeout(WATCHDOG).unwrap();
    let (send, done) = mpsc::channel();
    let start = Instant::now();
    let mut threads = Vec::new();
    for op in ["url", "progress", "search", "save"] {
        let state = state.clone();
        let send = send.clone();
        threads.push(thread::spawn(move || {
            let t = Instant::now();
            let valid = request(&state, foreground, op).unwrap();
            send.send((op, t.elapsed().as_micros(), valid)).unwrap();
        }));
    }
    drop(send);
    let mut before = Vec::new();
    while before.len() < 4 {
        let Ok(pair) = done.recv_timeout(TIMEOUT.saturating_sub(start.elapsed())) else {
            break;
        };
        before.push(pair);
    }
    let _ = release.send(());
    worker.join().unwrap();
    for task in threads {
        task.join().unwrap();
    }
    let after: Vec<_> = done.try_iter().collect();
    before.sort_unstable();
    println!(
        "LEGERE_GATE {}",
        serde_json::json!({
            "stage":stage,"timeoutMs":TIMEOUT.as_millis(),"before":before,"after":after,
        })
    );
    assert_eq!(before.len() + after.len(), 4);
    assert!(before.iter().all(|(_, _, valid)| *valid));
    assert_eq!(
        before.iter().map(|(op, _, _)| *op).collect::<Vec<_>>(),
        expected
    );
    assert_eq!(
        state
            .with_db(|db| db.with_read(|c| ProgressRepo::get(&SqlRepos, c, foreground)))
            .unwrap()
            .unwrap()
            .page_no,
        4
    );
}

#[test]
fn extraction_does_not_block_foreground() {
    gate("extract", &["progress", "save", "search", "url"]);
}

#[test]
fn wal_readers_do_not_wait_for_a_batch_commit() {
    gate("batch", &["progress", "search", "url"]);
}
