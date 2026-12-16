// 文件监控（docs/02 §8）：notify 只作为「触发器」，真正的差异判定仍在 scan_root 里。
//
// 这样做的好处：监控与手动扫描共用同一套 diff，不会出现两套判定逻辑互相打架。
// 防抖：同一根目录下 800ms 内的连续事件合并成一次扫描（编辑器保存/批量复制会产生大量事件）。

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter, Manager};

use crate::contracts::evt::{
    LibraryChangeKind, LibraryChangedEvent, ScanPhase, ScanProgressEvent, E_LIBRARY_CHANGED,
    E_LIBRARY_SCAN_PROGRESS,
};
use crate::error::ApiError;
use crate::library::scan::{clock_ms, scan_incremental, ScanOutcome};
use crate::state::AppState;

pub const DEBOUNCE_WINDOW: Duration = Duration::from_millis(800);
const MAX_DEBOUNCE: Duration = Duration::from_secs(8);

/// 防抖聚合器：纯逻辑，便于单测（不依赖真实时钟）。
#[derive(Debug)]
pub struct Debouncer {
    window: Duration,
    pending: BTreeSet<PathBuf>,
    first_event: Option<Instant>,
    last_event: Option<Instant>,
}

impl Debouncer {
    pub fn new(window: Duration) -> Self {
        Self {
            window,
            pending: BTreeSet::new(),
            first_event: None,
            last_event: None,
        }
    }

    pub fn push(&mut self, path: PathBuf, now: Instant) {
        if self.pending.len() < 256 {
            self.pending.insert(path);
        }
        self.first_event.get_or_insert(now);
        self.last_event = Some(now);
    }

    // 持续复制大量文献期间也应定期发现已写完的文件。
    fn deadline(&self) -> Option<Instant> {
        Some((self.last_event? + self.window).min(self.first_event? + MAX_DEBOUNCE))
    }

    pub fn ready(&self, now: Instant) -> bool {
        self.deadline().is_some_and(|end| now >= end)
    }

    /// 取走累积事件（冲刷）。
    pub fn take(&mut self) -> Vec<PathBuf> {
        self.first_event = None;
        self.last_event = None;
        std::mem::take(&mut self.pending).into_iter().collect()
    }

    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }
}

enum Signal {
    Dirty(PathBuf),
    Reschedule(Option<Instant>),
}

// 每根只持有一个监控和一个有界通知队列。替换或移除库根后旧发送端随之释放。
// 变更风暴期间保留“需要重新扫描”的信号已经足够，无需把每次写入排成一次扫描。
pub struct RootWatch {
    _watcher: Option<RecommendedWatcher>,
    signal: SyncSender<Signal>,
    path: PathBuf,
}

pub fn start_watcher(app: AppHandle, root_id: i64, root_path: PathBuf) -> Option<RootWatch> {
    let (tx, rx) = sync_channel::<Signal>(16);
    let events = tx.clone();
    let watch_path = root_path.clone();
    let path = root_path.clone();
    let polling = Arc::new(AtomicBool::new(false));
    let failed = polling.clone();
    let watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let path = match result {
            Ok(event) if matches!(event.kind, notify::EventKind::Access(_)) => return,
            Ok(event) => {
                // 目录移动、监控溢出和重命名可能没有 .pdf 后缀或根本没有路径。
                let data = matches!(
                    event.kind,
                    notify::EventKind::Modify(notify::event::ModifyKind::Data(_))
                );
                if data
                    && !event
                        .paths
                        .iter()
                        .any(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf")))
                {
                    return;
                }
                event
                    .paths
                    .into_iter()
                    .next()
                    .unwrap_or_else(|| watch_path.clone())
            }
            Err(err) => {
                failed.store(true, Ordering::Relaxed);
                tracing::warn!(?err, root_id, "监控异常，安排增量核对");
                watch_path.clone()
            }
        };
        let _ = events.try_send(Signal::Dirty(path));
    })
    .and_then(|mut watcher| {
        watcher.watch(&root_path, RecursiveMode::Recursive)?;
        Ok(watcher)
    })
    .map_err(|err| tracing::warn!(?err, root_id, "监控暂不可用，改用低频增量核对"))
    .ok();
    if watcher.is_none() {
        polling.store(true, Ordering::Relaxed);
    }
    std::thread::Builder::new()
        .name(format!("library-{root_id}"))
        .spawn(move || {
            let mut debouncer = Debouncer::new(DEBOUNCE_WINDOW);
            // 补查程序关闭期间发生的变更。刚添加的库若已显式刷新会撤销这次补查。
            let mut retry = Some(Instant::now() + Duration::from_secs(2));
            loop {
                let now = Instant::now();
                let deadline = [retry, debouncer.deadline()].into_iter().flatten().min();
                let timeout = deadline.map_or(Duration::from_secs(3600), |at| {
                    at.saturating_duration_since(now)
                });
                match rx.recv_timeout(timeout) {
                    Ok(Signal::Dirty(path)) => {
                        debouncer.push(path, Instant::now());
                    }
                    Ok(Signal::Reschedule(at)) => retry = at,
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => break,
                }
                let now = Instant::now();
                if polling.load(Ordering::Relaxed) && retry.is_none() {
                    retry = Some(now + Duration::from_secs(60));
                }
                if !debouncer.ready(now) && !retry.is_some_and(|at| now >= at) {
                    continue;
                }
                debouncer.take();
                retry = match scan_for_app(&app, root_id, &root_path) {
                    Ok(out) => out
                        .retry_in
                        .map(|delay| Instant::now() + delay)
                        .or_else(|| {
                            (polling.load(Ordering::Relaxed) || out.incomplete)
                                .then(|| Instant::now() + Duration::from_secs(60))
                        }),
                    Err(err) => {
                        polling.store(true, Ordering::Relaxed);
                        tracing::warn!(?err.code, root_id, "暂时无法扫描，稍后重试");
                        Some(Instant::now() + Duration::from_secs(60))
                    }
                };
            }
        })
        .map_err(|err| tracing::warn!(?err, root_id, "无法启动文件监控线程"))
        .ok()?;
    Some(RootWatch {
        _watcher: watcher,
        signal: tx,
        path,
    })
}

pub fn install(app: &AppHandle, root_id: i64, root_path: PathBuf) {
    let state = app.state::<AppState>();
    state.drop_watcher(root_id);
    if let Some(watcher) = start_watcher(app.clone(), root_id, root_path) {
        state.keep_watcher(root_id, watcher);
    }
}

pub fn explicit_scan(app: &AppHandle, id: i64, path: &Path) -> Result<ScanOutcome, ApiError> {
    let out = scan_for_app(app, id, path)?;
    let state = app.state::<AppState>();
    let next = out
        .retry_in
        .or_else(|| out.incomplete.then_some(Duration::from_secs(60)));
    if let Ok(watchers) = state.watchers.lock() {
        if let Some(watcher) = watchers.get(&id).filter(|watcher| watcher.path == path) {
            let _ = watcher
                .signal
                .try_send(Signal::Reschedule(next.map(|d| Instant::now() + d)));
        }
    }
    Ok(out)
}

fn scan_for_app(app: &AppHandle, id: i64, path: &Path) -> Result<ScanOutcome, ApiError> {
    let state = app.state::<AppState>();
    let send_progress = |phase, out: &ScanOutcome, error| {
        let _ = app.emit(
            E_LIBRARY_SCAN_PROGRESS,
            ScanProgressEvent {
                root_id: Some(id),
                phase,
                scanned: out.scanned as i64,
                added: (out.added + out.revived) as i64,
                updated: out.updated as i64,
                removed: out.removed as i64,
                error,
            },
        );
    };
    send_progress(ScanPhase::Walking, &ScanOutcome::default(), None);
    let mut committed = false;
    let result = state.with_db(|db| {
        scan_incremental(db, id, path, clock_ms(), |ids| {
            // 缓存失效、通知工作线程和广播事件一律在 commit 后进行。
            committed = true;
            for doc in ids {
                state.pdf_cache.invalidate(*doc);
            }
            state.index.notify();
        })
    });
    let mut kinds = vec![];
    let mut document_ids = vec![];
    match &result {
        Ok(out) => {
            if out.added + out.revived > 0 {
                kinds.push(LibraryChangeKind::Added);
            }
            if out.updated > 0 {
                kinds.push(LibraryChangeKind::Updated);
            }
            if out.removed > 0 {
                kinds.push(LibraryChangeKind::Removed);
            }
            if out.changed_ids.len() <= 128 {
                document_ids.clone_from(&out.changed_ids);
            }
            send_progress(ScanPhase::Done, out, None);
        }
        Err(err) => {
            if committed {
                kinds.push(LibraryChangeKind::Updated);
            }
            send_progress(ScanPhase::Done, &ScanOutcome::default(), Some(err.clone()));
        }
    }
    if !kinds.is_empty() {
        let _ = app.emit(
            E_LIBRARY_CHANGED,
            LibraryChangedEvent {
                kinds,
                document_ids,
                root_id: Some(id),
            },
        );
    }
    result
}
