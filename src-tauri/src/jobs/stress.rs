//! Reproducible, isolated release benchmark. Uses the same worker, event and
//! foreground request paths as the correctness tests. No artificial hold.
use super::{gates, query, queue, FileVersion, IndexService, RecordingSink};
use crate::{
    db::integrity,
    jobs::set_background_priority,
    search::{search_count, search_global},
};
use rusqlite::params;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::Path,
    sync::{mpsc, Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tracing::{
    field::{Field, Visit},
    Event, Subscriber,
};
use tracing_subscriber::{layer::Context, prelude::*, Layer};

#[cfg(windows)]
#[path = "priority_load.rs"]
mod priority_load;

#[derive(Default)]
struct Timing {
    message: String,
    elapsed_us: u64,
    wait_us: u64,
    held_us: u64,
    bytes: u64,
}

impl Visit for Timing {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.message = format!("{value:?}");
        }
    }
    fn record_u64(&mut self, field: &Field, value: u64) {
        match field.name() {
            "elapsed_us" => self.elapsed_us = value,
            "wait_us" => self.wait_us = value,
            "held_us" => self.held_us = value,
            "bytes" => self.bytes = value,
            _ => {}
        }
    }
}

#[derive(Clone, Default)]
struct Metrics(Arc<Mutex<BTreeMap<&'static str, Vec<u64>>>>);

impl Metrics {
    fn add(&self, key: &'static str, value: u64) {
        self.0.lock().unwrap().entry(key).or_default().push(value);
    }
    fn summary(&self) -> Value {
        let mut result = json!({});
        for (key, values) in self.0.lock().unwrap().iter_mut() {
            values.sort_unstable();
            let n = values.len();
            let rank = |pct: usize| values[(n * pct).div_ceil(100) - 1];
            result[*key] = json!({"n":n,"p50":rank(50),"p95":rank(95),"p99":rank(99),
                "max":values[n-1],"sum":values.iter().sum::<u64>()});
        }
        result
    }
    fn install(&self) -> tracing::subscriber::DefaultGuard {
        tracing::subscriber::set_default(tracing_subscriber::registry().with(self.clone()))
    }
}

impl<S: Subscriber> Layer<S> for Metrics {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let mut row = Timing::default();
        event.record(&mut row);
        match row.message.as_str() {
            "db.handle" => self.add("handleUs", row.wait_us),
            "db.write" => {
                self.add("writeWaitUs", row.wait_us);
                self.add("writeHoldUs", row.held_us);
            }
            "index.open" => self.add("openUs", row.elapsed_us),
            "index.decode" => self.add("decodeUs", row.elapsed_us),
            "index.segment" => self.add("segmentUs", row.elapsed_us),
            "index.batch" => {
                self.add("batchUs", row.elapsed_us);
                self.add("batchBytes", row.bytes);
            }
            _ => {}
        }
    }
}

fn size(p: &Path) -> u64 {
    p.metadata().map_or(0, |m| m.len())
}

fn measure(path: &Path, sha: &str, pages: i64) {
    let mut file = std::fs::File::open(path)
        .expect("generate fixtures with scripts/rebuild/make-fixtures.py --stress");
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).unwrap();
    assert_eq!(format!("{:x}", hash.finalize()), sha);
    drop(file);
    let (state, doc, other) = gates::fixture();
    let path_copy = state.data_dir.join("background.pdf");
    std::fs::copy(path, &path_copy).unwrap();
    let version = FileVersion::at_path(&path_copy).unwrap();
    let db = state.db().unwrap();
    db.transaction(|c| {
        c.execute("UPDATE documents SET page_count=?1,size_bytes=?2,mtime_ms=?3,file_identity=?4 WHERE id=?5",
            params![pages,version.size,version.mtime,version.identity,doc]).unwrap();
        c.execute("UPDATE index_generations SET processed_pages=?1,total_pages=?1 WHERE document_id=?2",
            params![pages,doc]).unwrap();
        Ok(())
    }).unwrap();
    let job = queue(&db, doc, 10);
    let before = size(db.path());
    let sidecar = db.path().with_file_name("legere.db-wal");
    let mut peak_wal = size(&sidecar);
    let (send, done) = mpsc::channel();
    let metrics = Metrics::default();
    let worker = metrics.clone();
    let background = db.clone();
    let task = thread::spawn(move || {
        #[cfg(windows)]
        let _load = priority_load::start();
        #[cfg(not(windows))]
        set_background_priority();
        let _guard = worker.install();
        let sink = RecordingSink::default();
        let started = Instant::now();
        assert!(IndexService::new().tick(&background, Some(&sink)).unwrap());
        let elapsed = started.elapsed().as_micros();
        let events = sink.terminal.borrow();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].job_id, job);
        assert_eq!(events[0].state, super::JobFinishState::Done);
        send.send((elapsed, sink.progress.borrow().len())).unwrap();
    });
    let foreground = Metrics::default();
    let guard = foreground.install();
    let started = Instant::now();
    let (elapsed, events) = loop {
        for (op, key) in [
            ("progress", "progressUs"),
            ("url", "urlUs"),
            ("save", "saveUs"),
            ("search", "searchUs"),
        ] {
            let t = Instant::now();
            let old = gates::request(&state, other, op).unwrap();
            foreground.add(key, t.elapsed().as_micros() as u64);
            if !old {
                assert_eq!(op, "search");
                assert_eq!(
                    search_count(&db, &query("commonmark")).unwrap().pages,
                    pages
                );
            }
        }
        peak_wal = peak_wal.max(size(&sidecar));
        assert!(
            started.elapsed() < Duration::from_secs(600),
            "worker timeout"
        );
        match done.recv_timeout(Duration::from_millis(16)) {
            Ok(pair) => break pair,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(e) => panic!("worker stopped prematurely: {e:?}"),
        }
    };
    task.join().unwrap();
    drop(guard);
    peak_wal = peak_wal.max(size(&sidecar));
    let total = search_count(&db, &query("commonmark")).unwrap();
    assert_eq!((total.documents, total.pages), (1, pages));
    if pages == 1200 {
        let anchor = search_global(&db, &query("deepanchor")).unwrap();
        assert_eq!(anchor.items[0].hit_count, 1);
        assert_eq!(anchor.items[0].hits[0].page_no, 900);
    }
    let check = integrity::check(&db).unwrap();
    assert_eq!(
        (check.page_text_rows, check.fts_rows, check.orphan_pages),
        (pages, pages, 0)
    );
    assert!(check.mislabeled_documents.is_empty());
    let metrics = metrics.summary();
    assert_eq!(metrics["openUs"]["n"], 1);
    assert_eq!(metrics["decodeUs"]["n"], pages);
    assert_eq!(metrics["batchUs"]["n"], pages / 8);
    println!(
        "LEGERE_INDEX {}",
        json!({
            "fixtureSha256":sha,"pages":pages,"fileBytes":version.size,"elapsedUs":elapsed,
            "mainBeforeBytes":before,"mainAfterBytes":size(db.path()),"peakWalBytes":peak_wal,
            "worker":metrics,"foreground":foreground.summary(),"progressEvents":events,
        })
    );
}

#[test]
#[ignore = "requires generated synthetic fixtures and release profile"]
fn index_with_foreground_reads_and_progress_saves() {
    let root = std::env::var_os("LEGERE_BENCH_FIXTURES").expect("set LEGERE_BENCH_FIXTURES");
    let root = Path::new(&root);
    measure(
        &root.join("reader/mixed-1200.pdf"),
        "9746267e4be817bce8ab6bbd5634c39c94ce78d2a08d62790ab7845cc6dcb7b9",
        1200,
    );
    measure(
        &root.join("extra/background-12000.pdf"),
        "bd4fc7e1a0921e1087b0cd99ea8c2ac2323126a46dabb2ad9e34154980d5425b",
        12000,
    );
}
