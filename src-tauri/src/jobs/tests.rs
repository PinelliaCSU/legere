//! Fault injection is scoped to the indexing thread. Tests use generated files and
//! a separate WAL database. Crashes are a real process exit, never a simulated UI reset.
mod resilience;

use std::{
    collections::HashSet,
    fs::File,
    path::Path,
    process::Command,
    sync::{mpsc, Arc},
    thread,
    time::{Duration, Instant},
};

use lopdf::{dictionary, Document, Object, Stream};
use rusqlite::{params, Connection};

use super::{acquire_lease, gates, store, IndexEvents, IndexService};
use crate::{
    contracts::{
        dto::{GlobalSearchParams, IndexStatusDto, IndexWorkerOwner, SearchMode},
        evt::{IndexJobFinishedEvent, JobFinishState},
    },
    db::{
        integrity,
        repo::{DocumentRepo, LibraryRootRepo, NewDocument, SettingsRepo, SqlRepos},
        Db,
    },
    error::{ApiError, ApiErrorCode},
    index::{
        extract::PageEvent, source::FileVersion, DocMeta, LopdfExtractor, PageText, TextExtractor,
    },
    search::{search_count, search_global},
};

const PAGES: i64 = 25;
const WATCHDOG: Duration = Duration::from_secs(10);

fn pdf(path: &Path, text: &str) {
    let mut doc = Document::with_version("1.4");
    let pages = doc.new_object_id();
    let font =
        doc.add_object(dictionary! {"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica"});
    let resources = doc.add_object(dictionary! {"Font"=>dictionary!{"F1"=>font}});
    let mut kids = Vec::<Object>::new();
    for p in 1..=PAGES {
        let content = format!("BT /F1 12 Tf 12 72 Td ({text} page{p}) Tj ET");
        let stream = doc.add_object(Stream::new(dictionary! {}, content.into_bytes()));
        let id = doc.add_object(dictionary! {
            "Type"=>"Page","Parent"=>pages,"Resources"=>resources,"Contents"=>stream
        });
        kids.push(id.into());
    }
    doc.objects.insert(pages,dictionary!{
        "Type"=>"Pages","Kids"=>kids,"Count"=>PAGES,"MediaBox"=>vec![0.into(),0.into(),400.into(),500.into()]
    }.into());
    let root = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
    doc.trailer.set("Root", root);
    doc.save(path).unwrap();
}

fn fixture() -> (Arc<Db>, i64, i64) {
    let (state, document, other) = gates::fixture();
    let path = state.data_dir.join("background.pdf");
    pdf(&path, "replacement");
    let version = FileVersion::at_path(&path).unwrap();
    let db = state.db().unwrap();
    db.transaction(|c| {
        // Model an earlier extractor which only recognized a single text page.
        c.execute("UPDATE documents SET page_count=?1,size_bytes=?2,mtime_ms=?3,file_identity=?4 WHERE id=?5",
            params![PAGES,version.size,version.mtime,version.identity,document]).unwrap();
        c.execute("UPDATE index_generations SET processed_pages=?1,total_pages=?1 WHERE document_id=?2",
            params![PAGES,document]).unwrap();
        Ok(())
    }).unwrap();
    (db, document, other)
}

fn queue(db: &Db, id: i64, priority: i32) -> i64 {
    db.transaction(|c| store::enqueue(c, id, priority)).unwrap()
}

fn scalar(db: &Db, sql: &str) -> i64 {
    db.with_read(|c| Ok(c.query_row(sql, [], |r| r.get(0)).unwrap()))
        .unwrap()
}

fn query(word: &str) -> GlobalSearchParams {
    GlobalSearchParams {
        query: word.into(),
        mode: SearchMode::Phrase,
        root_ids: None,
        hits_per_document: 3,
        document_offset: 0,
        document_limit: 20,
    }
}

fn visible(c: &Connection, doc: i64) -> Vec<(i64, String)> {
    let mut stmt = c
        .prepare(
            "SELECT t.page_no,t.raw_text FROM documents d
         JOIN index_generations g ON g.document_id=d.id AND g.source_rev=d.source_rev
           AND g.generation=d.active_gen AND g.state='published'
         JOIN page_text t ON t.document_id=d.id AND t.generation=g.generation
         JOIN page_fts f ON f.rowid=t.id
         WHERE d.id=?1 AND d.deleted_at IS NULL AND d.text_state='indexed' ORDER BY t.page_no",
        )
        .unwrap();
    stmt.query_map([doc], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
}

#[test]
fn txt_worker_indexes_the_same_pages_the_reader_loads() {
    assert_text_worker_pages(
        "notes.TXT",
        format!("{}\nlegereanchor", "padding ".repeat(512)),
    );
}

#[test]
fn markdown_worker_indexes_the_same_pages_the_reader_loads() {
    assert_text_worker_pages(
        "notes.MD",
        format!(
            "# Heading\n\n{}\n\n## legereanchor\n",
            "padding ".repeat(512)
        ),
    );
}

fn assert_text_worker_pages(name: &str, content: String) {
    let (state, _, _) = gates::fixture();
    let db = state.db().unwrap();
    let dir = state.data_dir.join("text-library");
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, content).unwrap();
    let root = db
        .transaction(|c| SqlRepos.add(c, dir.to_str().unwrap(), "text"))
        .unwrap();
    let now = crate::library::scan::clock_ms() + 60_000;
    let scanned = crate::library::scan::scan_root_with_now(&db, root.id, &dir, now).unwrap();
    assert_eq!(scanned.added, 1);
    let id = db
        .with_read(|c| {
            Ok(c.query_row(
                "SELECT id FROM documents WHERE library_root_id=?1",
                [root.id],
                |r| r.get::<_, i64>(0),
            )
            .unwrap())
        })
        .unwrap();
    assert!(IndexService::new().tick(&db, None).unwrap());
    let pages = crate::commands::library::read_text_document(&db, id).unwrap();
    assert_eq!(pages.len(), 2);
    assert_eq!(
        db.with_read(|c| Ok(visible(c, id))).unwrap(),
        pages
            .into_iter()
            .enumerate()
            .map(|(i, text)| (i as i64 + 1, text))
            .collect::<Vec<_>>()
    );
    let result = search_global(&db, &query("legereanchor")).unwrap();
    assert_eq!(result.total_documents, 1);
    assert_eq!(result.items[0].document.id, id);
    assert_eq!(result.items[0].hits[0].page_no, 2);
}

fn assert_version(db: &Db, doc: i64, word: &str) {
    let list = db.with_read(|c| Ok(visible(c, doc))).unwrap();
    let expected = match word {
        "markword" => vec![(1, word.to_owned())],
        "" => Vec::new(),
        _ => (1..=PAGES)
            .map(|p| (p, format!("\n{word} page{p}\n")))
            .collect(),
    };
    assert_eq!(list, expected);
    for term in ["markword", "replacement", "overwritten"] {
        let count = if word == term {
            expected.len() as i64
        } else {
            0
        };
        let params = query(term);
        let results = search_global(db, &params).unwrap();
        let totals = search_count(db, &params).unwrap();
        assert_eq!(totals.documents, i64::from(count != 0));
        assert_eq!(totals.pages, count);
        assert_eq!(results.total_documents, totals.documents);
        if count != 0 {
            assert_eq!(results.items[0].document.id, doc);
            assert_eq!(results.items[0].hit_count, count);
            assert!(results.items[0]
                .hits
                .iter()
                .all(|h| h.snippet.contains(term)));
        }
    }
    let report = integrity::check(db).unwrap();
    assert_eq!(report.orphan_pages, 0);
    assert_eq!(report.fts_rows, report.page_text_rows);
    assert!(report.mislabeled_documents.is_empty());
}

fn assert_event(db: &Db, job: i64, expected: JobFinishState) {
    let events = store::take_events(db).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0].job_id, job);
    assert_eq!(events[0].state, expected);
    assert_eq!(
        events[0].error.is_some(),
        expected == JobFinishState::Failed
    );
    assert!(store::take_events(db).unwrap().is_empty());
}

#[test]
fn crash_after_second_batch_before_and_after_publish() {
    const PREFIX: &str = "LEGERE_CRASH_FIXTURE_";
    if let Some(stem) = std::env::var_os(format!("{PREFIX}DIR")) {
        let stem = stem.to_str().unwrap();
        assert!(stem.starts_with("legere-gate-"));
        assert_eq!(Path::new(stem).file_name().unwrap(), stem);
        let dir = std::env::temp_dir().join(stem);
        assert_eq!(
            dir.canonicalize().unwrap().parent().unwrap(),
            std::env::temp_dir().canonicalize().unwrap()
        );
        assert_eq!(
            std::fs::read_to_string(dir.join(".synthetic")).unwrap(),
            "index-crash-test"
        );
        let stage = std::env::var(format!("{PREFIX}STAGE")).unwrap();
        let db = Db::open(&dir.join("legere.db")).unwrap();
        let _lease = acquire_lease(&db).unwrap().unwrap();
        let mut commits = 0;
        gates::install(move |at| {
            if at == "committed" {
                commits += 1;
            }
            if at == stage && (stage != "committed" || commits == 2) {
                std::process::exit(73);
            }
        });
        IndexService::new().tick(&db, None).unwrap();
        panic!("fault boundary not reached");
    }
    for stage in ["committed", "before_publish", "published"] {
        let (db, doc, _) = fixture();
        let job = queue(&db, doc, 10);
        let path = db.path().to_path_buf();
        let dir = path.parent().unwrap();
        std::fs::write(dir.join(".synthetic"), "index-crash-test").unwrap();
        drop(db);
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "jobs::tests::crash_after_second_batch_before_and_after_publish",
                "--nocapture",
            ])
            .env(format!("{PREFIX}DIR"), dir.file_name().unwrap())
            .env(format!("{PREFIX}STAGE"), stage)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + WATCHDOG;
        loop {
            if let Some(status) = child.try_wait().unwrap() {
                assert_eq!(status.code(), Some(73), "boundary {stage}");
                break;
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("crash watchdog expired at {stage}");
            }
            thread::sleep(Duration::from_millis(10));
        }
        let db = Db::open(&path).unwrap();
        assert_version(
            &db,
            doc,
            if stage == "published" {
                "replacement"
            } else {
                "markword"
            },
        );
        let pages = scalar(
            &db,
            "SELECT processed_pages FROM index_generations ORDER BY generation DESC LIMIT 1",
        );
        assert_eq!(pages, if stage == "committed" { 16 } else { PAGES });
        let _lease = acquire_lease(&db).unwrap().unwrap();
        assert!(acquire_lease(&db).unwrap().is_none());
        store::recover(&db).unwrap();
        let service = IndexService::new();
        assert_eq!(
            service.status(&db).unwrap().queued,
            i64::from(stage != "published")
        );
        while service.tick(&db, None).unwrap() {}
        assert_version(&db, doc, "replacement");
        assert_eq!(scalar(&db, "SELECT COUNT(*) FROM index_generations"), 1);
        assert_event(&db, job, JobFinishState::Done);
    }
}

#[test]
fn snapshots_survive_rebuild_and_retirement() {
    let (db, doc, _) = fixture();
    let service = IndexService::new();
    assert_eq!(store::rebuild_all(&db, Some(999999)).unwrap(), 0);
    assert_eq!(store::rebuild_all(&db, None).unwrap(), 2);
    assert_eq!(store::rebuild_all(&db, None).unwrap(), 0);
    assert_version(&db, doc, "markword");
    db.with_read(|c| {
        let snapshot = c.unchecked_transaction().unwrap();
        let old = visible(&snapshot, doc);
        assert_eq!(old, [(1, String::from("markword"))]);
        while service.tick(&db, None)? {}
        assert_eq!(visible(&snapshot, doc), old);
        Ok(())
    })
    .unwrap();
    assert_version(&db, doc, "replacement");
    assert_eq!(
        scalar(
            &db,
            "SELECT COUNT(*) FROM index_generations WHERE state<>'published'"
        ),
        0
    );
    assert_eq!(scalar(&db, "SELECT version FROM search_revision"), 4);
}

// Return only after all threads have been released, including an assertion or timeout.
struct Blocked {
    signal: mpsc::Sender<()>,
    done: mpsc::Receiver<()>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Blocked {
    fn wait(&mut self) {
        let _ = self.signal.send(());
        self.done.recv_timeout(WATCHDOG).unwrap();
        self.thread.take().unwrap().join().unwrap();
    }
}
impl Drop for Blocked {
    fn drop(&mut self) {
        let _ = self.signal.send(());
    }
}

fn block(db: Arc<Db>, service: Arc<IndexService>, stage: &'static str) -> Blocked {
    let (enter, entered) = mpsc::channel();
    let (signal, wait) = mpsc::channel();
    let (complete, done) = mpsc::channel();
    let task = thread::spawn(move || {
        let mut remaining = if stage == "committed" { 2 } else { 1 };
        gates::install(move |at| {
            if at == stage && remaining > 0 {
                remaining -= 1;
                if remaining > 0 {
                    return;
                }
                enter.send(()).unwrap();
                let _ = wait.recv_timeout(WATCHDOG);
            }
        });
        let job = store::claim(&db).unwrap().unwrap();
        service.execute(&db, &job, &LopdfExtractor, None).unwrap();
        complete.send(()).unwrap();
    });
    entered.recv_timeout(WATCHDOG).unwrap();
    Blocked {
        signal,
        done,
        thread: Some(task),
    }
}

#[test]
fn cancel_between_claim_and_execute_does_not_start_the_extractor() {
    let (db, doc, _) = fixture();
    let id = queue(&db, doc, 10);
    let service = IndexService::new();
    let job = store::claim(&db).unwrap().unwrap();
    assert!(store::cancel(&db, id).unwrap());
    service.notify();
    let entered = std::rc::Rc::new(std::cell::Cell::new(false));
    let probe = entered.clone();
    gates::install(move |stage| {
        if stage == "extract" {
            probe.set(true);
        }
    });
    service.execute(&db, &job, &LopdfExtractor, None).unwrap();
    gates::install(|_| {});
    assert!(!entered.get());
    assert_event(&db, id, JobFinishState::Canceled);
    assert_version(&db, doc, "markword");
}

#[test]
fn cancel_and_publish_have_one_winner_and_one_event() {
    for stage in ["committed", "before_publish", "publishing", "published"] {
        let (db, doc, _) = fixture();
        let job = queue(&db, doc, 10);
        let service = Arc::new(IndexService::new());
        let mut blocked = block(db.clone(), service.clone(), stage);
        assert_version(
            &db,
            doc,
            if stage == "published" {
                "replacement"
            } else {
                "markword"
            },
        );
        let (ready, issued) = mpsc::channel();
        let (tx, rx) = mpsc::channel();
        let cancel_db = db.clone();
        let cancel = thread::spawn(move || {
            ready.send(()).unwrap();
            tx.send(store::cancel(&cancel_db, job).unwrap()).unwrap();
            service.notify();
        });
        issued.recv_timeout(WATCHDOG).unwrap();
        if matches!(stage, "before_publish" | "committed") {
            assert!(rx.recv_timeout(WATCHDOG).unwrap());
            blocked.wait();
            assert_version(&db, doc, "markword");
            assert_event(&db, job, JobFinishState::Canceled);
        } else if stage == "publishing" {
            assert_eq!(
                rx.recv_timeout(Duration::from_millis(100)),
                Err(mpsc::RecvTimeoutError::Timeout)
            );
            blocked.wait();
            assert!(!rx.recv_timeout(WATCHDOG).unwrap());
            assert_version(&db, doc, "replacement");
            assert_event(&db, job, JobFinishState::Done);
        } else {
            assert!(!rx.recv_timeout(WATCHDOG).unwrap());
            blocked.wait();
            assert_version(&db, doc, "replacement");
            assert_event(&db, job, JobFinishState::Done);
        }
        cancel.join().unwrap();
        assert!(!store::cancel(&db, job).unwrap());
        assert!(!store::cancel(&db, 999999).unwrap());
    }
}

#[test]
fn same_size_same_mtime_replacement_is_detected_before_watcher_notification() {
    for stage in ["committed", "before_publish"] {
        let (db, doc, _) = fixture();
        let job = queue(&db, doc, 10);
        let service = Arc::new(IndexService::new());
        let mut blocked = block(db.clone(), service.clone(), stage);
        let path = db.path().with_file_name("background.pdf");
        let original = FileVersion::at_path(&path).unwrap();
        let mtime = path.metadata().unwrap().modified().unwrap();
        std::fs::rename(&path, path.with_extension("old")).unwrap();
        pdf(&path, "overwritten");
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        let replaced = FileVersion::at_path(&path).unwrap();
        assert_eq!(
            (original.size, original.mtime),
            (replaced.size, replaced.mtime)
        );
        assert_ne!(original.identity, replaced.identity);
        blocked.wait();
        assert_version(&db, doc, "");
        assert_event(&db, job, JobFinishState::Canceled);
        assert_eq!(service.status(&db).unwrap().queued, 1);
        // Re-check the replacement without sleeping. The original source was
        // freshly created and the captured mtime must be respected after restart.
        assert_eq!(
            scalar(
                &db,
                "SELECT ready_at_ms FROM indexing_jobs WHERE state='queued'"
            ),
            replaced.mtime + 2000
        );
        db.transaction(|c| {
            c.execute(
                "UPDATE indexing_jobs SET ready_at_ms=0 WHERE state='queued'",
                [],
            )
            .unwrap();
            Ok(())
        })
        .unwrap();
        while service.tick(&db, None).unwrap() {}
        assert_version(&db, doc, "overwritten");
    }
}

#[test]
fn replaced_root_and_reused_document_id_cannot_inherit_a_worker() {
    let (db, doc, _) = fixture();
    let job = queue(&db, doc, 10);
    let service = Arc::new(IndexService::new());
    let mut blocked = block(db.clone(), service, "before_publish");
    db.transaction(|c| {
        SqlRepos.set(c, "reader.lastDocumentId", &doc.to_string())?;
        let root = SqlRepos.list(c)?[0].id;
        SqlRepos.purge_documents_of_root(c, root)?;
        SqlRepos.replace_path(c, root, "newroot")?;
        assert!(!SqlRepos.get_all(c)?.contains_key("reader.lastDocumentId"));
        let new_id = SqlRepos.insert_found(
            c,
            NewDocument {
                library_root_id: root,
                rel_path: "new.pdf",
                abs_path: "newroot/new.pdf",
                file_name: "new.pdf",
                size_bytes: 1,
                mtime_ms: 1,
            },
        )?;
        assert!(new_id > doc);
        // Simulate an older writer explicitly reintroducing the vacated id.
        c.execute(
            "UPDATE documents SET id=?1 WHERE id=?2",
            params![doc, new_id],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    blocked.wait();
    assert_event(&db, job, JobFinishState::Canceled);
    assert_version(&db, doc, "");
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM page_text"), 0);
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM index_generations"), 0);
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM page_fts"), 0);
    assert_eq!(
        scalar(
            &db,
            "SELECT COUNT(*) FROM documents WHERE text_state='pending'"
        ),
        1
    );
}

struct ErrorAfterTwoBatches {
    retry: bool,
}
impl TextExtractor for ErrorAfterTwoBatches {
    fn extract(
        &self,
        _file: &mut File,
        _skip: i64,
        sink: &mut dyn FnMut(PageEvent) -> Result<(), ApiError>,
    ) -> Result<DocMeta, ApiError> {
        sink(PageEvent::Opened(PAGES))?;
        for page_no in 1..=16 {
            sink(PageEvent::BeforePage)?;
            sink(PageEvent::Decoded(PageText {
                page_no,
                text: "replacement".to_string(),
            }))?;
        }
        Err(ApiError::new(
            ApiErrorCode::Io,
            "injected read error",
            self.retry,
        ))
    }
}

#[test]
fn retries_get_new_tokens_keep_old_snapshot_and_emit_terminal_once() {
    let (db, doc, _) = fixture();
    let id = queue(&db, doc, 10);
    assert_eq!(queue(&db, doc, 0), id);
    let mut owners = HashSet::new();
    let service = IndexService::new();
    for attempt in 0..=3 {
        let job = store::claim(&db).unwrap().unwrap();
        assert_eq!(job.id, id);
        assert_eq!(job.attempts, attempt);
        assert_eq!(job.priority, 0);
        assert!(owners.insert(job.owner.clone()));
        assert_eq!(queue(&db, doc, 10), id);
        service
            .execute(&db, &job, &ErrorAfterTwoBatches { retry: true }, None)
            .unwrap();
        assert_version(&db, doc, "markword");
        if attempt < 3 {
            assert!(store::take_events(&db).unwrap().is_empty());
        }
    }
    assert!(store::claim(&db).unwrap().is_none());
    assert_event(&db, id, JobFinishState::Failed);
    while store::collect_retired(&db).unwrap() {}
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM page_text"), 1);
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM page_fts"), 1);
}

#[test]
fn failed_batch_rolls_back_page_and_fts_together() {
    let (db, doc, _) = fixture();
    let job = queue(&db, doc, 10);
    db.transaction(|c| {
        c.execute_batch(
            "CREATE TRIGGER fault BEFORE INSERT ON page_text WHEN NEW.page_no=18
                         BEGIN SELECT RAISE(ABORT,'injected write failure'); END;",
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    let service = IndexService::new();
    let claimed = store::claim(&db).unwrap().unwrap();
    service
        .execute(&db, &claimed, &LopdfExtractor, None)
        .unwrap();
    assert_event(&db, job, JobFinishState::Failed);
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM page_text"), 17);
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM page_fts"), 17);
    assert_version(&db, doc, "markword");
}

#[test]
fn higher_priority_suspends_at_batch_and_resumes_with_new_owner() {
    let (db, doc, other) = fixture();
    let low = queue(&db, doc, 10);
    let service = IndexService::new();
    let first = store::claim(&db).unwrap().unwrap();
    let high = queue(&db, other, 0);
    service.execute(&db, &first, &LopdfExtractor, None).unwrap();
    assert_eq!(
        scalar(
            &db,
            "SELECT processed_pages FROM index_generations WHERE state='building'"
        ),
        8
    );
    assert_version(&db, doc, "markword");
    let priority = store::claim(&db).unwrap().unwrap();
    assert_eq!(priority.id, high);
    service
        .execute(&db, &priority, &LopdfExtractor, None)
        .unwrap();
    assert_event(&db, high, JobFinishState::Done);
    let resumed = store::claim(&db).unwrap().unwrap();
    assert_eq!(resumed.id, low);
    assert_eq!(resumed.generation, first.generation);
    assert_eq!(resumed.processed, 8);
    assert_ne!(resumed.owner, first.owner);
    assert!(!db.with_read(|c| store::owns(c, &first)).unwrap());
    service
        .execute(&db, &resumed, &LopdfExtractor, None)
        .unwrap();
    assert_event(&db, low, JobFinishState::Done);
    assert_version(&db, doc, "replacement");
}

#[test]
fn pause_stops_inside_one_book_and_cancel_close_and_manual_resume_wake_it() {
    for action in ["resume", "cancel", "close"] {
        let (db, doc, _) = fixture();
        let job = queue(&db, doc, 10);
        let service = Arc::new(IndexService::new());
        let lease = service.claim_worker(&db).unwrap().unwrap();
        let index = service.clone();
        let background = db.clone();
        let (notice, at_boundary) = mpsc::channel();
        let (release, wait) = mpsc::channel();
        let (finish, done) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut first = true;
            let mut paused = false;
            gates::install(move |stage| {
                if stage == "committed" && first {
                    first = false;
                    notice.send(stage.to_string()).unwrap();
                    let _ = wait.recv_timeout(WATCHDOG);
                }
                if stage == "paused" && !paused {
                    paused = true;
                    notice.send(stage.to_string()).unwrap();
                }
            });
            index.tick(&background, None).unwrap();
            finish.send(()).unwrap();
        });
        assert_eq!(at_boundary.recv_timeout(WATCHDOG).unwrap(), "committed");
        let start = Instant::now();
        service.set_paused(true, Some("reader")).unwrap();
        release.send(()).unwrap();
        assert_eq!(at_boundary.recv_timeout(WATCHDOG).unwrap(), "paused");
        let pause_us = start.elapsed().as_micros();
        let snapshot = service.status(&db).unwrap();
        assert!(snapshot.paused && !snapshot.manual_paused);
        let current = snapshot.current.unwrap();
        assert_eq!((current.page_no, current.total_pages), (8, PAGES));
        if action == "resume" {
            service.set_paused(true, None).unwrap();
            service.set_paused(false, Some("reader")).unwrap();
            let snapshot = service.status(&db).unwrap();
            assert!(snapshot.paused && snapshot.manual_paused);
        }
        assert_eq!(
            done.recv_timeout(Duration::from_millis(120)),
            Err(mpsc::RecvTimeoutError::Timeout)
        );
        assert_eq!(
            scalar(
                &db,
                "SELECT processed_pages FROM index_generations WHERE state='building'"
            ),
            8
        );
        let wake = Instant::now();
        match action {
            "resume" => service.set_paused(false, Some("manual")).unwrap(),
            "cancel" => {
                assert!(store::cancel(&db, job).unwrap());
                service.notify();
            }
            _ => service.shutdown(),
        }
        done.recv_timeout(WATCHDOG).unwrap();
        worker.join().unwrap();
        drop(lease);
        println!(
            "index_pause {action} pause_us={pause_us} action_to_exit_us={}",
            wake.elapsed().as_micros()
        );
        if action == "resume" {
            assert_version(&db, doc, "replacement");
            assert_event(&db, job, JobFinishState::Done);
        } else {
            assert_version(&db, doc, "markword");
            if action == "cancel" {
                assert_event(&db, job, JobFinishState::Canceled);
            } else {
                assert_eq!(
                    scalar(
                        &db,
                        "SELECT COUNT(*) FROM indexing_jobs WHERE state='queued'"
                    ),
                    1
                );
                assert!(store::take_events(&db).unwrap().is_empty());
                super::drain_queue(&db).unwrap();
                assert_version(&db, doc, "replacement");
                assert_event(&db, job, JobFinishState::Done);
            }
        }
    }
}

#[derive(Default)]
struct RecordingSink {
    terminal: std::cell::RefCell<Vec<IndexJobFinishedEvent>>,
    progress: std::cell::RefCell<Vec<(Instant, IndexStatusDto)>>,
    invalidated: std::cell::RefCell<Vec<i64>>,
}

impl IndexEvents for RecordingSink {
    fn finished(&self, event: IndexJobFinishedEvent) {
        self.terminal.borrow_mut().push(event);
    }
    fn progress(&self, status: IndexStatusDto) {
        self.progress.borrow_mut().push((Instant::now(), status));
    }
    fn invalidate(&self, id: i64) {
        self.invalidated.borrow_mut().push(id);
    }
}

#[test]
fn worker_lease_controls_manual_pause_and_reader_takeover() {
    let (db, doc, _) = fixture();
    let first = IndexService::new();
    let second = IndexService::new();
    assert_eq!(
        second.status(&db).unwrap().worker_owner,
        IndexWorkerOwner::Starting
    );
    assert_eq!(
        second.set_paused(true, None).unwrap_err().code,
        ApiErrorCode::Busy
    );
    let lease = first.claim_worker(&db).unwrap().unwrap();
    let id = queue(&db, doc, 10);
    let job = store::claim(&db).unwrap().unwrap();
    assert!(second.claim_worker(&db).unwrap().is_none());
    assert!(db.with_read(|c| store::owns(c, &job)).unwrap());
    let revision = second.snapshot().2;
    for pause in [true, false] {
        assert_eq!(
            second.set_paused(pause, Some("manual")).unwrap_err().code,
            ApiErrorCode::Busy
        );
    }
    second.set_paused(true, Some("reader")).unwrap();
    assert_eq!(second.snapshot().2, revision);
    let external = second.status(&db).unwrap();
    assert_eq!(external.worker_owner, IndexWorkerOwner::External);
    assert!(!external.paused && !external.manual_paused && external.current.is_none());
    assert_eq!(external.running, 1);
    assert_eq!(
        serde_json::to_value(external).unwrap()["workerOwner"],
        "external"
    );
    assert!(!first.status(&db).unwrap().paused);
    drop(lease);

    let _taken = second.claim_worker(&db).unwrap().unwrap();
    let local = second.status(&db).unwrap();
    assert_eq!(local.worker_owner, IndexWorkerOwner::Local);
    assert_eq!((local.running, local.queued), (0, 1));
    assert!(local.paused && !local.manual_paused);
    second.set_paused(false, Some("reader")).unwrap();
    assert!(!second.status(&db).unwrap().paused);
    while second.tick(&db, None).unwrap() {}
    assert_event(&db, id, JobFinishState::Done);
    assert_version(&db, doc, "replacement");
}

#[test]
fn another_worker_taking_the_lock_clears_obsolete_manual_pause() {
    let (db, _, _) = fixture();
    let local = IndexService::new();
    let lease = local.claim_worker(&db).unwrap().unwrap();
    local.set_paused(true, None).unwrap();
    local.set_owner(IndexWorkerOwner::Starting);
    drop(lease);
    let other = acquire_lease(&db).unwrap().unwrap();
    assert!(local.claim_worker(&db).unwrap().is_none());
    local.set_paused(true, Some("reader")).unwrap();
    local.set_paused(false, Some("reader")).unwrap();
    drop(other);
    let _lease = local.claim_worker(&db).unwrap().unwrap();
    let status = local.status(&db).unwrap();
    assert_eq!(status.worker_owner, IndexWorkerOwner::Local);
    assert!(!status.paused && !status.manual_paused);
}

#[test]
fn standby_reports_only_changed_counts_without_consuming_events() {
    let (db, doc, _) = fixture();
    let _owner = acquire_lease(&db).unwrap().unwrap();
    let mut observer = super::standby::Observer::default();
    let sink = RecordingSink::default();
    observer.poll(&db, &sink).unwrap();
    observer.poll(&db, &sink).unwrap();
    db.transaction(|c| {
        c.execute(
            "UPDATE documents SET last_opened_at='2026-12-16' WHERE id=?1",
            [doc],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
    observer.poll(&db, &sink).unwrap();
    assert_eq!(sink.progress.borrow().len(), 1);
    let job = db
        .transaction(|c| {
            let id = store::enqueue(c, doc, 10)?;
            observer.poll(&db, &sink)?;
            assert_eq!(sink.progress.borrow().len(), 1);
            Ok(id)
        })
        .unwrap();
    observer.poll(&db, &sink).unwrap();
    assert!(store::cancel(&db, job).unwrap());
    observer.poll(&db, &sink).unwrap();
    let reports = sink.progress.borrow();
    assert_eq!(reports.len(), 3);
    assert_eq!((reports[1].1.queued, reports[2].1.queued), (1, 0));
    assert!(reports
        .iter()
        .all(|(_, s)| s.worker_owner == IndexWorkerOwner::External));
    assert!(sink.terminal.borrow().is_empty());
    assert_event(&db, job, JobFinishState::Canceled);
}

#[test]
fn only_committed_terminal_events_are_delivered_and_status_is_throttled() {
    let (db, doc, other) = fixture();
    let service = IndexService::new();
    let sink = RecordingSink::default();
    let a = queue(&db, doc, 10);
    let b = queue(&db, other, 10);
    assert!(store::cancel(&db, b).unwrap());
    assert!(!store::cancel(&db, b).unwrap());
    while service.tick(&db, Some(&sink)).unwrap() {}
    service.notify();
    service.emit_events(&db, &sink).unwrap();
    thread::sleep(super::PROGRESS_THROTTLE);
    service.emit_events(&db, &sink).unwrap();
    let terminal = sink.terminal.borrow();
    assert_eq!(terminal.len(), 2);
    assert!(terminal
        .iter()
        .any(|e| e.job_id == a && e.state == JobFinishState::Done));
    assert!(terminal
        .iter()
        .any(|e| e.job_id == b && e.state == JobFinishState::Canceled));
    let events = sink.progress.borrow();
    assert!(events.len() >= 2);
    for w in events.windows(2) {
        assert!(w[1].0.duration_since(w[0].0) >= super::PROGRESS_THROTTLE);
    }
    let last = &events.last().unwrap().1;
    assert_eq!(
        (last.running, last.queued, last.documents_indexed),
        (0, 0, 1)
    );
}

struct EmptyOrMissing {
    incomplete: bool,
}

impl TextExtractor for EmptyOrMissing {
    fn extract(
        &self,
        _file: &mut File,
        _skip: i64,
        sink: &mut dyn FnMut(PageEvent) -> Result<(), ApiError>,
    ) -> Result<DocMeta, ApiError> {
        sink(PageEvent::Opened(PAGES))?;
        for page_no in 1..=PAGES {
            if self.incomplete && page_no == 12 {
                continue;
            }
            sink(PageEvent::BeforePage)?;
            sink(PageEvent::Decoded(PageText {
                page_no,
                text: String::new(),
            }))?;
        }
        Ok(DocMeta {
            page_count: PAGES,
            ..Default::default()
        })
    }
}

#[test]
fn only_verified_all_empty_books_switch_to_no_text() {
    let (db, doc, _) = fixture();
    let service = IndexService::new();
    for incomplete in [true, false] {
        let id = queue(&db, doc, 10);
        let job = store::claim(&db).unwrap().unwrap();
        service
            .execute(&db, &job, &EmptyOrMissing { incomplete }, None)
            .unwrap();
        if incomplete {
            assert_version(&db, doc, "markword");
            assert_event(&db, id, JobFinishState::Failed);
        } else {
            assert_version(&db, doc, "");
            assert_event(&db, id, JobFinishState::Done);
            assert_eq!(service.status(&db).unwrap().documents_no_text, 1);
            assert_eq!(
                scalar(
                    &db,
                    "SELECT total_pages FROM index_generations WHERE state='published'"
                ),
                PAGES
            );
        }
    }
}

#[test]
fn source_removal_and_revival_revoke_queued_and_running_owners() {
    let (db, doc, other) = fixture();
    let pending = queue(&db, other, 10);
    let running = queue(&db, doc, 0);
    let previous = store::claim(&db).unwrap().unwrap();
    db.transaction(|c| {
        SqlRepos.soft_delete(c, other)?;
        SqlRepos.soft_delete(c, doc)?;
        SqlRepos.revive(c, doc)?;
        store::enqueue(c, doc, 10)?;
        Ok(())
    })
    .unwrap();
    let service = IndexService::new();
    service
        .execute(&db, &previous, &LopdfExtractor, None)
        .unwrap();
    assert_version(&db, doc, "");
    assert_eq!(service.status(&db).unwrap().queued, 1);
    let events = store::take_events(&db).unwrap();
    assert_eq!(events.len(), 2);
    assert!(events
        .iter()
        .all(|e| [pending, running].contains(&e.job_id) && e.state == JobFinishState::Canceled));
    while service.tick(&db, None).unwrap() {}
    assert_version(&db, doc, "replacement");
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM index_generations"), 1);
}

#[path = "stress.rs"]
mod stress;

#[test]
fn sqlite_full_after_two_batches_before_publish_and_during_event_drain() {
    for (stage, trigger, expected_pages) in [
        (
            "second_batch",
            "BEFORE INSERT ON page_text WHEN NEW.page_no=18",
            16,
        ),
        (
            "before_publish",
            "AFTER UPDATE OF active_gen ON documents",
            PAGES,
        ),
        ("published", "BEFORE DELETE ON job_events", PAGES),
    ] {
        let (db, doc, _) = fixture();
        let id = queue(&db, doc, 10);
        db.with_write(|c| {
            c.execute_batch(&format!(
                "CREATE TABLE disk_limit(payload BLOB);
                 CREATE TRIGGER fill_disk {trigger} BEGIN INSERT INTO disk_limit VALUES(zeroblob(2097152)); END;"
            )).unwrap();
            let size=c.query_row("PRAGMA page_count",[],|r|r.get::<_,i64>(0)).unwrap();
            c.query_row(&format!("PRAGMA max_page_count={}",size+32),[],|r|r.get::<_,i64>(0)).unwrap();
            Ok(())
        }).unwrap();
        let service = IndexService::new();
        let claimed = store::claim(&db).unwrap().unwrap();
        service
            .execute(&db, &claimed, &LopdfExtractor, None)
            .unwrap();
        if stage == "published" {
            let err = store::take_events(&db).unwrap_err();
            assert!(err.detail.unwrap_or_default().contains("full"));
        } else {
            assert_eq!(
                scalar(
                    &db,
                    "SELECT COUNT(*) FROM indexing_jobs WHERE error_code='E_DB' AND state='failed'"
                ),
                1
            );
        }
        assert_eq!(scalar(&db, "SELECT COUNT(*) FROM disk_limit"), 0);
        assert_eq!(
            scalar(&db, "SELECT COUNT(*) FROM page_text"),
            1 + expected_pages
        );
        assert_eq!(
            scalar(&db, "SELECT COUNT(*) FROM page_fts"),
            1 + expected_pages
        );
        let path = db.path().to_owned();
        drop(db);
        let db = Db::open(&path).unwrap();
        db.transaction(|c| {
            c.execute_batch("DROP TRIGGER fill_disk; DROP TABLE disk_limit;")
                .unwrap();
            Ok(())
        })
        .unwrap();
        store::recover(&db).unwrap();
        while store::collect_retired(&db).unwrap() {}
        if stage == "published" {
            assert_version(&db, doc, "replacement");
            assert_event(&db, id, JobFinishState::Done);
        } else {
            assert_version(&db, doc, "markword");
            assert_event(&db, id, JobFinishState::Failed);
        }
    }
}

#[test]
fn a_source_change_during_a_decode_failure_revokes_the_old_version_and_waits_to_settle() {
    let (db, doc, other) = fixture();
    let id = queue(&db, doc, 0);
    let service = IndexService::new();
    let job = store::claim(&db).unwrap().unwrap();
    let path = job.path.clone();
    let mut commits = 0;
    gates::install(move |stage| {
        if stage == "committed" {
            commits += 1;
            if commits == 2 {
                std::fs::rename(&path, path.with_extension("previous")).unwrap();
                pdf(&path, "overwritten");
                // Capture a deterministic future mtime even if the test runner is descheduled.
                let future = std::time::SystemTime::now() + Duration::from_secs(120);
                File::options()
                    .write(true)
                    .open(&path)
                    .unwrap()
                    .set_modified(future)
                    .unwrap();
            }
        }
    });
    service
        .execute(&db, &job, &ErrorAfterTwoBatches { retry: false }, None)
        .unwrap();
    gates::install(|_| {});
    assert_version(&db, doc, "");
    assert_event(&db, id, JobFinishState::Canceled);
    assert_eq!(service.status(&db).unwrap().queued, 1);
    let next = queue(&db, other, 10);
    let picked = store::claim(&db).unwrap().unwrap();
    assert_eq!(picked.id, next);
    service
        .execute(&db, &picked, &LopdfExtractor, None)
        .unwrap();
    assert_event(&db, next, JobFinishState::Done);
    assert!(store::claim(&db).unwrap().is_none());
    assert_eq!(service.status(&db).unwrap().queued, 1);
}

#[test]
fn source_replacement_after_publish_invalidates_immediately_and_reindexes_the_new_revision() {
    let (db, doc, _) = fixture();
    let id = queue(&db, doc, 10);
    let service = IndexService::new();
    service.tick(&db, None).unwrap();
    assert_version(&db, doc, "replacement");
    assert_event(&db, id, JobFinishState::Done);
    let path = db.path().with_file_name("background.pdf");
    let mtime = path.metadata().unwrap().modified().unwrap();
    std::fs::rename(&path, path.with_extension("previous")).unwrap();
    pdf(&path, "overwritten");
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(mtime)
        .unwrap();
    let fresh = FileVersion::at_path(&path).unwrap();
    let next = db
        .transaction(|c| {
            SqlRepos.update_facts(c, doc, fresh.size, fresh.mtime)?;
            crate::db::repo::set_file_identity(c, doc, &fresh.identity)?;
            store::enqueue(c, doc, 10)
        })
        .unwrap();
    assert!(!store::cancel(&db, id).unwrap());
    assert_version(&db, doc, "");
    while service.tick(&db, None).unwrap() {}
    assert_version(&db, doc, "overwritten");
    assert_event(&db, next, JobFinishState::Done);
}

#[test]
fn a_temporarily_missing_directory_is_not_a_deletion() {
    let (db, doc, _) = fixture();
    let id = queue(&db, doc, 10);
    let mut job = store::claim(&db).unwrap().unwrap();
    job.path = db.path().with_file_name("offline").join("background.pdf");
    IndexService::new()
        .execute(&db, &job, &LopdfExtractor, None)
        .unwrap();
    assert_version(&db, doc, "markword");
    assert_eq!(
        scalar(
            &db,
            "SELECT COUNT(*) FROM documents WHERE deleted_at IS NOT NULL"
        ),
        0
    );
    assert_eq!(
        scalar(
            &db,
            "SELECT COUNT(*) FROM indexing_jobs WHERE state='queued' AND attempts=1"
        ),
        1
    );
    assert!(store::cancel(&db, id).unwrap());
}

#[test]
fn root_scoped_rebuild_releases_the_writer_after_every_64_documents() {
    let (db, _, _) = fixture();
    let root = db
        .transaction(|c| {
            let root = SqlRepos.add(c, "second-root", "second")?.id;
            for id in 1..=130 {
                let name = format!("book-{id}.pdf");
                SqlRepos.insert_found(
                    c,
                    NewDocument {
                        library_root_id: root,
                        rel_path: &name,
                        abs_path: &format!("second-root/{name}"),
                        file_name: &name,
                        size_bytes: 10,
                        mtime_ms: 100,
                    },
                )?;
            }
            Ok(root)
        })
        .unwrap();
    let writer = db.clone();
    let (send, done) = mpsc::channel();
    let task = thread::spawn(move || {
        let report = writer.clone();
        gates::install(move |stage| {
            if stage == "rebuild_queued" {
                // Taking a write reservation here would hang if the previous
                // transaction still held the lock.
                report
                    .transaction(|c| SqlRepos.set(c, "probe", "ok"))
                    .unwrap();
                send.send(scalar(
                    &report,
                    "SELECT COUNT(*) FROM indexing_jobs WHERE state='queued'",
                ))
                .unwrap();
            }
        });
        store::rebuild_all(&writer, Some(root)).unwrap()
    });
    for expected in [64, 128, 130] {
        assert_eq!(done.recv_timeout(WATCHDOG).unwrap(), expected);
    }
    assert_eq!(task.join().unwrap(), 130);
    assert_eq!(store::rebuild_all(&db, Some(root)).unwrap(), 0);
    assert_eq!(store::rebuild_all(&db, None).unwrap(), 2);
}

struct UnevenPages;
impl TextExtractor for UnevenPages {
    fn extract(
        &self,
        _file: &mut File,
        _skip: i64,
        sink: &mut dyn FnMut(PageEvent) -> Result<(), ApiError>,
    ) -> Result<DocMeta, ApiError> {
        sink(PageEvent::Opened(5))?;
        for (n, count) in [1, 31_000, 31_000, 60_000, 1].into_iter().enumerate() {
            sink(PageEvent::BeforePage)?;
            sink(PageEvent::Decoded(PageText {
                page_no: n as i64 + 1,
                text: "abcdefghi ".repeat(count),
            }))?;
        }
        Ok(DocMeta {
            page_count: 5,
            ..Default::default()
        })
    }
}

#[test]
fn batch_byte_limit_counts_raw_and_segmented_text_and_keeps_a_large_page_whole() {
    let (db, doc, _) = fixture();
    let id = queue(&db, doc, 10);
    let job = store::claim(&db).unwrap().unwrap();
    let snapshot = db.clone();
    let (report, pages) = mpsc::channel();
    gates::install(move |stage| {
        if stage == "committed" {
            report
                .send(scalar(
                    &snapshot,
                    "SELECT processed_pages FROM index_generations WHERE state='building'",
                ))
                .unwrap();
        }
    });
    IndexService::new()
        .execute(&db, &job, &UnevenPages, None)
        .unwrap();
    gates::install(|_| {});
    assert_eq!(pages.try_iter().collect::<Vec<_>>(), [2, 3, 4, 5]);
    assert_eq!(
        scalar(
            &db,
            "SELECT length(raw_text) FROM page_text WHERE page_no=4"
        ),
        600_000
    );
    assert_eq!(search_count(&db, &query("abcdefghi")).unwrap().pages, 5);
    assert_event(&db, id, JobFinishState::Done);
}
