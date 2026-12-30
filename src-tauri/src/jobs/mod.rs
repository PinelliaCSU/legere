//! Single background worker. SQLite owns queue ordering and terminal states.
//! A single condition variable handles wakeups, pause reasons and shutdown.
//! There is no lock order between this control plane and the database.
mod standby;
pub(crate) mod store;
pub use store::enqueue;

use std::{
    collections::HashMap,
    panic::{catch_unwind, AssertUnwindSafe},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

use rusqlite::Connection;
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    contracts::{
        dto::{IndexCurrentDto, IndexStatusDto, IndexWorkerOwner},
        evt::{
            IndexJobFinishedEvent, LibraryChangeKind, LibraryChangedEvent, E_INDEX_JOB_FINISHED,
            E_INDEX_PROGRESS, E_LIBRARY_CHANGED,
        },
    },
    db::{db_err, Db},
    error::{ApiError, ApiErrorCode},
    index::{index_document, LopdfExtractor, TextExtractor},
    state::AppState,
};
use store::Job;

const PROGRESS_THROTTLE: Duration = Duration::from_millis(250);
const IDLE_CHECK: Duration = Duration::from_secs(2);

/// The queue and the worker stay independent of WebView2. Only this small
/// adapter knows how to deliver their committed state to a desktop window.
trait IndexEvents {
    fn progress(&self, status: IndexStatusDto);
    fn finished(&self, event: IndexJobFinishedEvent);
    fn invalidate(&self, id: i64);
    fn reconciled(&self, _root: i64) {}
}

impl IndexEvents for AppHandle {
    fn progress(&self, status: IndexStatusDto) {
        let _ = self.emit(E_INDEX_PROGRESS, status);
    }
    fn finished(&self, event: IndexJobFinishedEvent) {
        let _ = self.emit(E_INDEX_JOB_FINISHED, event);
    }
    fn invalidate(&self, id: i64) {
        self.state::<AppState>().pdf_cache.invalidate(id);
    }
    fn reconciled(&self, root: i64) {
        let _ = self.emit(
            E_LIBRARY_CHANGED,
            LibraryChangedEvent {
                root_id: Some(root),
                document_ids: Vec::new(),
                kinds: vec![LibraryChangeKind::Updated],
            },
        );
    }
}

#[derive(Default)]
struct Control {
    owner: IndexWorkerOwner,
    manual: bool,
    reader: bool,
    closed: bool,
    revision: u64,
    current: Option<IndexCurrentDto>,
    dirty: bool,
    last_progress: Option<Instant>,
    recheck_after: HashMap<i64, Instant>,
}

impl Control {
    fn paused(&self) -> bool {
        self.manual || self.reader
    }
}

#[derive(Default)]
pub struct IndexService {
    control: Mutex<Control>,
    wake: Condvar,
}

impl IndexService {
    pub fn new() -> Self {
        Self::default()
    }

    fn update(&self, change: impl FnOnce(&mut Control)) {
        let mut ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
        change(&mut ctl);
        self.signal(&mut ctl);
    }

    fn signal(&self, ctl: &mut Control) {
        ctl.dirty = true;
        ctl.revision = ctl.revision.wrapping_add(1);
        self.wake.notify_all();
    }

    fn set_owner(&self, owner: IndexWorkerOwner) {
        let mut ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
        if ctl.owner != owner {
            ctl.owner = owner;
            if owner == IndexWorkerOwner::External {
                ctl.manual = false;
            }
            ctl.last_progress = None;
            ctl.dirty = owner != IndexWorkerOwner::External;
        }
    }

    pub fn notify(&self) {
        self.update(|_| {});
    }
    pub fn shutdown(&self) {
        self.update(|ctl| ctl.closed = true);
    }

    pub fn set_paused(&self, paused: bool, source: Option<&str>) -> Result<(), ApiError> {
        let mut ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
        let local = ctl.owner == IndexWorkerOwner::Local && !ctl.closed;
        match source {
            Some("reader") => {
                // Keep only this window's current interaction. It can matter
                // at takeover but must not wake or pretend to pause a peer.
                ctl.reader = paused;
                if !local {
                    return Ok(());
                }
            }
            Some("manual") | None if local => ctl.manual = paused,
            Some("manual") | None => {
                return Err(ApiError::new(
                    ApiErrorCode::Busy,
                    "请在管理索引的 Legere 窗口中操作",
                    true,
                ))
            }
            _ => {
                return Err(ApiError::new(
                    ApiErrorCode::InvalidArg,
                    "未知暂停来源",
                    false,
                ))
            }
        }
        self.signal(&mut ctl);
        drop(ctl);
        tracing::debug!(paused, source, "index.pause");
        Ok(())
    }

    pub fn status(&self, db: &Db) -> Result<IndexStatusDto, ApiError> {
        let (owner, paused, manual, current) = {
            let ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
            (ctl.owner, ctl.paused(), ctl.manual, ctl.current.clone())
        };
        db.with_read(|c| store::status(c, owner, paused, manual, current))
    }

    fn snapshot(&self) -> (bool, bool, u64) {
        let ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
        (ctl.closed, ctl.paused(), ctl.revision)
    }

    fn wait(&self, revision: u64, timeout: Duration) {
        let ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
        // Recheck the revision to avoid losing wakeups between polling SQLite
        // and sleeping. A timeout also detects an import from another process.
        let _guard = self.wake.wait_timeout_while(ctl, timeout, |state| {
            !state.closed && state.revision == revision
        });
    }

    fn report(&self, db: &Db, app: &dyn IndexEvents) -> Result<(), ApiError> {
        {
            let mut ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
            if !ctl.dirty
                || ctl
                    .last_progress
                    .is_some_and(|t| t.elapsed() < PROGRESS_THROTTLE)
            {
                return Ok(());
            }
            ctl.dirty = false;
        }
        app.progress(self.status(db)?);
        self.control
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .last_progress = Some(Instant::now());
        Ok(())
    }

    fn emit_events(&self, db: &Db, app: &dyn IndexEvents) -> Result<bool, ApiError> {
        let events = store::take_events(db)?;
        let pending = events.len() == 64;
        for event in events {
            app.finished(event);
        }
        self.report(db, app)?;
        Ok(pending)
    }

    fn execute(
        &self,
        db: &Db,
        job: &Job,
        extractor: &dyn TextExtractor,
        app: Option<&dyn IndexEvents>,
    ) -> Result<(), ApiError> {
        let started = Instant::now();
        // A cancellation may have committed after claim and before this
        // function starts. Always verify the first owner before opening a PDF.
        let mut observed = None;
        let mut last_check = Instant::now();
        let invalidate = |id| {
            if let Some(app) = app {
                app.invalidate(id);
            }
            self.notify();
        };
        let mut check = |page_no, total_pages| {
            loop {
                let (closed, paused, revision) = {
                    let mut ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
                    ctl.current = Some(IndexCurrentDto {
                        document_id: job.document_id,
                        page_no,
                        total_pages,
                    });
                    ctl.dirty = true;
                    (ctl.closed, ctl.paused(), ctl.revision)
                };
                if closed {
                    return Err(store::canceled());
                }
                if Some(revision) != observed || last_check.elapsed() >= PROGRESS_THROTTLE {
                    db.with_read(|c| store::ensure_owner(c, job))?;
                    observed = Some(revision);
                    last_check = Instant::now();
                }
                if let Some(app) = app {
                    self.report(db, app)?;
                }
                if !paused {
                    break;
                }
                tracing::debug!(job_id = job.id, page_no, "index.yield");
                #[cfg(test)]
                gates::reach("paused");
                if let Some(app) = app {
                    self.emit_events(db, app)?;
                }
                self.wait(revision, PROGRESS_THROTTLE);
            }
            Ok(())
        };
        // A malformed PDF must not leave a permanently running job or stop the entire library.
        let result = catch_unwind(AssertUnwindSafe(|| {
            if let Some((root, path)) = &job.recheck {
                check(0, 0)?;
                // A burst of renames normally gets resolved by one watcher
                // scan. Coalesce any remaining probes (including after restart)
                // without walking the tree once per stale document.
                let delay = {
                    let mut ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
                    let now = Instant::now();
                    ctl.recheck_after.retain(|_, deadline| *deadline > now);
                    if let Some(deadline) = ctl.recheck_after.get(root) {
                        Some((deadline.duration_since(now).as_millis() as i64).max(250))
                    } else {
                        ctl.recheck_after
                            .insert(*root, now + Duration::from_secs(2));
                        None
                    }
                };
                if let Some(delay) = delay {
                    return store::postpone_probe(db, job, delay);
                }
                #[cfg(test)]
                gates::reach("source_recheck");
                let mut changed = false;
                let outcome = crate::library::scan::scan_checked(
                    db,
                    *root,
                    path,
                    crate::library::scan::clock_ms(),
                    Some(job),
                    |ids| {
                        changed = true;
                        for &id in ids {
                            invalidate(id);
                        }
                    },
                );
                if changed {
                    if let Some(app) = app {
                        app.reconciled(*root);
                    }
                }
                let outcome = outcome?;
                if !db.with_read(|c| store::owns(c, job))? {
                    return Ok(());
                }
                // A different branch being unreadable must not starve an
                // unchanged book whose original path has already returned.
                if (outcome.incomplete || outcome.settling > 0)
                    && !crate::index::source::FileVersion::at_path(&job.path).is_ok_and(|v| {
                        v.size == job.size
                            && v.mtime == job.mtime
                            && job.identity.as_ref().is_some_and(|id| id == &v.identity)
                    })
                {
                    return store::postpone_probe(
                        db,
                        job,
                        if outcome.incomplete { 60_000 } else { 2_000 },
                    );
                }
            }
            index_document(db, job, extractor, &mut check, invalidate)
        }))
        .unwrap_or_else(|_| {
            Err(ApiError::new(
                ApiErrorCode::PdfCorrupt,
                "解析 PDF 失败",
                false,
            ))
        });
        {
            let mut ctl = self.control.lock().unwrap_or_else(|e| e.into_inner());
            ctl.current = None;
            ctl.dirty = true;
        }
        tracing::debug!(job_id=job.id,elapsed_ms=started.elapsed().as_millis() as u64,
                        error=?result.as_ref().err().map(|e|e.code),"index.attempt");
        if let Err(e) = result {
            store::fail(db, job, &e)?;
        }
        Ok(())
    }

    fn tick(&self, db: &Db, app: Option<&dyn IndexEvents>) -> Result<bool, ApiError> {
        let (closed, paused, _) = self.snapshot();
        if closed {
            return Ok(false);
        }
        let mut more = false;
        if !paused {
            if let Some(job) = store::claim(db)? {
                if let Some(format) = crate::library::text_format(&job.path) {
                    self.execute(
                        db,
                        &job,
                        &crate::index::plain_text::PlainTextExtractor(format),
                        app,
                    )?;
                } else {
                    self.execute(db, &job, &LopdfExtractor, app)?;
                }
                more = true;
            }
            let (closed, paused, _) = self.snapshot();
            if !closed && !paused {
                more |= store::collect_retired(db)?;
            }
        }
        if let Some(app) = app {
            more |= self.emit_events(db, app)?;
        }
        Ok(more)
    }

    fn claim_worker(&self, db: &Db) -> Result<Option<Connection>, ApiError> {
        let lease = acquire_lease(db)?;
        if lease.is_some() {
            store::recover(db)?;
            self.set_owner(IndexWorkerOwner::Local);
        } else {
            self.set_owner(IndexWorkerOwner::External);
        }
        Ok(lease)
    }

    pub fn spawn_worker(self: &Arc<Self>, app: AppHandle) {
        let Ok(db) = app.state::<AppState>().db() else {
            return;
        };
        let service = self.clone();
        std::thread::spawn(move || {
            set_background_priority();
            let mut lease = None;
            let mut standby = standby::Observer::default();
            loop {
                let (closed, _, revision) = service.snapshot();
                if closed {
                    break;
                }
                let mut run = || -> Result<bool, ApiError> {
                    if lease.is_none() {
                        let Some(handle) = service.claim_worker(&db)? else {
                            if let Err(err) = standby.poll(&db, &app) {
                                tracing::warn!(?err, "暂时无法读取其他窗口的索引进度");
                            }
                            return Ok(false);
                        };
                        standby = standby::Observer::default();
                        lease = Some(handle);
                    }
                    service.tick(&db, Some(&app))
                };
                match run() {
                    Ok(true) => continue,
                    Ok(false) => {}
                    Err(err) => {
                        // A failed final write (for example SQL_FULL) leaves the
                        // ownership row intact. Recover it before claiming another job.
                        tracing::warn!(?err, "索引任务暂时无法继续");
                        service.set_owner(IndexWorkerOwner::Starting);
                        lease = None;
                        standby = standby::Observer::default();
                        let _ = service.report(&db, &app);
                    }
                }
                if lease.is_none() {
                    // Local imports and reader gestures do not affect a
                    // different worker. Only shutdown interrupts this wait.
                    let ctl = service.control.lock().unwrap_or_else(|e| e.into_inner());
                    let _guard = service
                        .wake
                        .wait_timeout_while(ctl, IDLE_CHECK, |c| !c.closed);
                    continue;
                }
                let dirty = service
                    .control
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .dirty;
                service.wait(revision, if dirty { PROGRESS_THROTTLE } else { IDLE_CHECK });
            }
        });
    }
}

fn set_background_priority() {
    #[cfg(windows)]
    crate::db::enter_index_worker();
}

/// A separate zero-content SQLite file is a crash-safe OS lease. It holds no
/// lock on the library and avoids reclaiming a live worker in another process.
fn acquire_lease(db: &Db) -> Result<Option<Connection>, ApiError> {
    let lock = Connection::open(db.path().with_extension("worker.lock"))
        .map_err(|e| db_err("打开索引工作锁失败", e))?;
    lock.busy_timeout(Duration::ZERO)
        .map_err(|e| db_err("配置工作锁失败", e))?;
    match lock.execute_batch("BEGIN IMMEDIATE") {
        Ok(()) => Ok(Some(lock)),
        Err(e) if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) => Ok(None),
        Err(e) => Err(db_err("取得索引所有权失败", e)),
    }
}

#[cfg(test)]
pub(crate) mod gates;
#[cfg(test)]
mod tests;

#[cfg(test)]
fn run_one(state: &AppState, document_id: i64) -> Result<(), ApiError> {
    let db = state.db()?;
    db.transaction(|c| enqueue(c, document_id, 10))?;
    assert!(state.index.tick(&db, None)?);
    Ok(())
}

#[cfg(test)]
pub(crate) fn drain_queue(db: &Db) -> Result<usize, ApiError> {
    let service = IndexService::new();
    let _lease = acquire_lease(db)?.expect("isolated worker");
    store::recover(db)?;
    while service.tick(db, None)? {}
    let status = service.status(db)?;
    Ok((status.documents_indexed + status.documents_no_text) as usize)
}
