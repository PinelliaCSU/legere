//! 同一库根的手动刷新和文件通知共用一次增量扫描。
//! 文件树遍历和身份识别均在写锁外，只有一个小批次的变更和持久入队共享事务。
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};

use crate::db::repo::{path_key, set_file_identity, DocFact, DocumentRepo, NewDocument, SqlRepos};
use crate::db::{db_err, io_err, now_utc, Db};
use crate::error::{ApiError, ApiErrorCode};
use crate::index::source::{same_saved_file, stable_file_key, FileVersion};

const SETTLE_MS: i64 = 2_000;
const WRITE_BATCH: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundFile {
    pub rel_path: String,
    pub abs_path: String,
    pub size_bytes: i64,
    pub mtime_ms: i64,
    pub identity: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ScanOutcome {
    pub scanned: usize,
    pub added: usize,
    pub updated: usize,
    pub revived: usize,
    pub removed: usize,
    pub changed_ids: Vec<i64>,
    pub retry_in: Option<Duration>,
    pub settling: usize,
    pub incomplete: bool,
}

#[derive(Default)]
struct Inventory {
    found: Vec<FoundFile>,
    settling: HashMap<String, String>,
    retry_in: Option<Duration>,
    incomplete: bool,
}

fn inventory(
    root: &Path,
    now_ms: i64,
    due: Option<&crate::jobs::store::Job>,
) -> Result<Inventory, ApiError> {
    let mut result = Inventory::default();
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(err) if dir == root => return Err(io_err("文献库暂时不可访问", err)),
            Err(_) => {
                // 子树未读完时仍可接纳其余已确认的新增/修改，但本轮禁止推断任何删除。
                result.incomplete = true;
                continue;
            }
        };
        for entry in entries {
            let Ok(entry) = entry else {
                result.incomplete = true;
                continue;
            };
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                result.incomplete = true;
                continue;
            };
            if kind.is_dir() {
                // 目录联接可能指回祖先，不能让它拖住整棵树。
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    match entry.metadata() {
                        Ok(m) if m.file_attributes() & 0x400 != 0 => continue,
                        Err(_) => {
                            result.incomplete = true;
                            continue;
                        }
                        _ => {}
                    }
                }
                pending.push(path);
                continue;
            }
            if !kind.is_file()
                || !path
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
            {
                continue;
            }
            let rel_path = path
                .strip_prefix(root)
                .expect("directory descendant")
                .to_string_lossy()
                .replace('\\', "/");
            // 使用同一个文件句柄的版本、长度和时间，避免两次 stat 之间被替换。
            let version = match FileVersion::at_path(&path) {
                Ok(v) => v,
                Err(_) => {
                    result.incomplete = true;
                    continue;
                }
            };
            let age = now_ms.saturating_sub(version.mtime);
            // A queued metadata probe has already passed its persisted
            // settlement deadline. A further change still starts a new wait.
            let due_here = due.is_some_and(|job| {
                job.path == path && job.size == version.size && job.mtime == version.mtime
            });
            if age < SETTLE_MS && !due_here {
                result
                    .settling
                    .insert(path_key(&rel_path), version.identity);
                let delay =
                    Duration::from_millis(SETTLE_MS.saturating_sub(age).clamp(100, 60_000) as u64);
                result.retry_in = Some(result.retry_in.map_or(delay, |old| old.min(delay)));
                continue;
            }
            result.found.push(FoundFile {
                rel_path,
                abs_path: path.to_string_lossy().replace('\\', "/"),
                size_bytes: version.size,
                mtime_ms: version.mtime,
                identity: version.identity,
            });
        }
    }
    Ok(result)
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ScanDiff {
    pub insert: Vec<FoundFile>,
    pub update: Vec<(i64, FoundFile)>,
    pub moved: Vec<(i64, FoundFile)>,
    pub revive: Vec<(i64, FoundFile)>,
    pub remove: Vec<i64>,
    pub identify: Vec<(i64, String)>,
    displaced: HashMap<i64, i64>,
    reused: HashSet<i64>,
}

impl ScanDiff {
    fn record_change(&mut self, fact: &DocFact, file: FoundFile) {
        let same_file = fact
            .file_identity
            .as_deref()
            .is_some_and(|identity| stable_file_key(identity) == stable_file_key(&file.identity));
        if same_file
            && fact.rel_path != file.rel_path
            && fact.size_bytes == file.size_bytes
            && fact.mtime_ms == file.mtime_ms
        {
            self.moved.push((fact.id, file));
        } else {
            self.update.push((fact.id, file));
        }
    }
}

pub fn diff(existing: &[DocFact], found: &[FoundFile]) -> ScanDiff {
    reconcile(existing, found, &HashMap::new(), false)
}

// Rows displaced by a different, identified book keep their real paths, file
// identity, bookmarks and progress. Only the two uniqueness keys are retired.
// The scanner never descends into dot-prefixed directories.
const DISPLACED: &str = ".legere-displaced/";

fn reconcile(
    existing: &[DocFact],
    found: &[FoundFile],
    settling: &HashMap<String, String>,
    incomplete: bool,
) -> ScanDiff {
    let mut d = ScanDiff::default();
    if existing.is_empty() {
        d.insert.extend_from_slice(found);
        return d;
    }
    let by_path: HashMap<_, _> = existing
        .iter()
        .map(|f| (f.rel_path_key.as_str(), f))
        .collect();
    // A stable native identity can take precedence over a path only for a
    // one-to-one match. Hard links must not combine two sets of reading data.
    struct Candidate<'a> {
        file: &'a FoundFile,
        record: Option<&'a DocFact>,
    }
    let mut identities = HashMap::with_capacity(found.len());
    let mut protected = HashSet::new();
    let waiting: HashSet<_> = settling.values().map(|s| stable_file_key(s)).collect();
    for file in found {
        let key = stable_file_key(&file.identity);
        if !waiting.contains(key) {
            identities
                .entry(key)
                .and_modify(|slot| *slot = None)
                .or_insert(Some(Candidate { file, record: None }));
        }
    }
    for fact in existing {
        let identity = fact.file_identity.as_deref().map(stable_file_key);
        if settling.contains_key(&fact.rel_path_key)
            || identity.is_some_and(|key| waiting.contains(key))
        {
            protected.insert(fact.id);
        }
        let Some(slot) = identity.and_then(|key| identities.get_mut(key)) else {
            continue;
        };
        let Some(candidate) = slot else {
            continue;
        };
        // A watcher may observe a rename in two scans, even across a
        // restart. Count missing hard-link aliases, but discard obsolete
        // versions before checking uniqueness so a recycled number cannot
        // block the new book's future moves.
        if fact.deleted_at.is_some() {
            let file = candidate.file;
            let target = by_path
                .get(path_key(&file.rel_path).as_str())
                .and_then(|f| f.file_identity.as_deref());
            if !fact
                .file_identity
                .as_deref()
                .is_some_and(|old| same_saved_file(old, &file.identity, target))
            {
                continue;
            }
        }
        if candidate.record.replace(fact).is_some() {
            *slot = None;
        }
    }
    let native = |file: &FoundFile| {
        identities
            .get(stable_file_key(&file.identity))
            .and_then(Option::as_ref)
            .and_then(|candidate| candidate.record)
    };

    // Reserve both ends before assigning documents by path. This handles
    // swaps and a new file arriving at the same time its predecessor moves.
    let mut assigned = HashSet::new();
    let mut bindings = Vec::with_capacity(found.len());
    let mut dependents = HashMap::new();
    for file in found {
        let key = path_key(&file.rel_path);
        let occupant = by_path.get(key.as_str()).copied();
        let source = native(file);
        if let Some(fact) = source {
            assigned.insert(fact.id);
            if fact.rel_path_key != key {
                if incomplete {
                    protected.insert(fact.id);
                }
                if let Some(old) = occupant {
                    dependents.insert(old.id, fact.id);
                    d.displaced.insert(fact.id, old.id);
                }
            }
        }
        bindings.push((file, source, occupant));
    }
    // In an incomplete tree or during a write, defer the connected moves.
    // Unrelated additions, updates and deletions can still progress.
    let mut pending: Vec<_> = protected.iter().copied().collect();
    while let Some(id) = pending.pop() {
        for next in [dependents.get(&id), d.displaced.get(&id)]
            .into_iter()
            .flatten()
        {
            if protected.insert(*next) {
                pending.push(*next);
            }
        }
    }
    for (file, source, occupant) in bindings {
        if source.is_some_and(|f| protected.contains(&f.id))
            || occupant.is_some_and(|f| protected.contains(&f.id))
        {
            continue;
        }
        let Some(fact) = source.or_else(|| occupant.filter(|f| !assigned.contains(&f.id))) else {
            d.insert.push(file.clone());
            continue;
        };
        assigned.insert(fact.id);
        if fact.deleted_at.is_some() {
            if source.is_none()
                && fact
                    .file_identity
                    .as_deref()
                    .is_some_and(|old| !same_saved_file(old, &file.identity, None))
            {
                d.reused.insert(fact.id);
            }
            d.revive.push((fact.id, file.clone()));
        } else if fact.size_bytes != file.size_bytes
            || fact.mtime_ms != file.mtime_ms
            || fact.rel_path != file.rel_path
            || fact
                .file_identity
                .as_ref()
                .is_some_and(|v| v != &file.identity)
        {
            d.record_change(fact, file.clone());
        } else if fact.file_identity.is_none() {
            d.identify.push((fact.id, file.identity.clone()));
        }
    }
    if !incomplete {
        d.remove.extend(
            existing
                .iter()
                .filter(|f| {
                    f.deleted_at.is_none()
                        && !assigned.contains(&f.id)
                        && !protected.contains(&f.id)
                })
                .map(|f| f.id),
        );
    }
    d
}

type RootKey = (PathBuf, i64);
type ScanLocks = HashMap<RootKey, Weak<Mutex<()>>>;

pub(crate) fn root_lock(db: &Db, id: i64) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<ScanLocks>> = OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    locks.retain(|_, guard| guard.strong_count() > 0);
    let weak = locks.entry((db.path().to_path_buf(), id)).or_default();
    weak.upgrade().unwrap_or_else(|| {
        let guard = Arc::new(Mutex::new(()));
        *weak = Arc::downgrade(&guard);
        guard
    })
}

fn check_root(conn: &Connection, id: i64, path: &str) -> Result<(), ApiError> {
    let current: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM library_roots WHERE id=?1 AND replace(path,char(92),'/')=?2 AND enabled=1)",
            params![id, path],
            |row| row.get(0),
        )
        .map_err(|e| db_err("核对文献库失败", e))?;
    if !current {
        return Err(ApiError::new(ApiErrorCode::Canceled, "库根已变更", false));
    }
    Ok(())
}

#[derive(Clone, Copy)]
enum UpdateKind {
    Content,
    Move,
    ReusedPath,
}

#[derive(Clone, Copy)]
enum Change<'a> {
    New(&'a FoundFile),
    Update(i64, &'a FoundFile, UpdateKind),
    Remove(i64),
    Identify(i64, &'a str),
}

fn reserve_missing(
    conn: &Connection,
    root: i64,
    id: i64,
    file: &FoundFile,
) -> Result<bool, ApiError> {
    conn.prepare_cached(
        "UPDATE documents SET rel_path_key=?1,abs_path_key=?1
         WHERE id=?2 AND library_root_id=?3 AND deleted_at IS NOT NULL
           AND rel_path_key=?4 AND (last_opened_at IS NOT NULL
             OR EXISTS(SELECT 1 FROM reading_progress WHERE document_id=?2)
             OR EXISTS(SELECT 1 FROM bookmarks WHERE document_id=?2)
             OR EXISTS(SELECT 1 FROM app_settings WHERE key='reader.lastDocumentId'
                       AND trim(value)=CAST(?2 AS TEXT)))",
    )
    .and_then(|mut stmt| {
        stmt.execute(params![
            format!("{DISPLACED}{id}"),
            id,
            root,
            path_key(&file.rel_path)
        ])
    })
    .map(|rows| rows == 1)
    .map_err(|e| db_err("保留暂时缺失的文献记录失败", e))
}

impl Change<'_> {
    fn apply(
        &self,
        conn: &Connection,
        root: i64,
        displaced: &HashMap<i64, i64>,
    ) -> Result<Option<i64>, ApiError> {
        // A different object may arrive at the old name before the missing
        // book returns. Reserve its reading data and release only its keys
        // in the same transaction as the new insert. An unmarked path can
        // still use the normal v1 revival semantics.
        let action = match *self {
            Change::Update(id, file, UpdateKind::ReusedPath)
                if reserve_missing(conn, root, id, file)? =>
            {
                Change::New(file)
            }
            change => change,
        };
        let (id, file) = match action {
            Change::New(file) => {
                let id = SqlRepos.insert_found(
                    conn,
                    NewDocument {
                        library_root_id: root,
                        rel_path: &file.rel_path,
                        abs_path: &file.abs_path,
                        file_name: file.rel_path.rsplit('/').next().unwrap_or(&file.rel_path),
                        size_bytes: file.size_bytes,
                        mtime_ms: file.mtime_ms,
                    },
                )?;
                (id, file)
            }
            Change::Update(id, file, kind) => {
                if let Some(&old) = displaced.get(&id) {
                    // Vacate only the expected prior owner's keys. If its move
                    // is in a later batch, it remains safely recoverable by
                    // identity even if the application exits between commits.
                    conn.execute(
                        "UPDATE documents SET rel_path_key=?1,abs_path_key=?1,
                         source_rev=source_rev+(deleted_at IS NULL),active_gen=NULL,text_state='pending',
                         deleted_at=COALESCE(deleted_at,?2) WHERE id=?3 AND library_root_id=?4 AND rel_path_key=?5",
                        params![format!("{DISPLACED}{old}"), now_utc(), old, root, path_key(&file.rel_path)],
                    ).map_err(|e| db_err("保留旧文献记录失败",e))?;
                }
                if matches!(kind, UpdateKind::Move) {
                    // Keep metadata, bookmarks and progress for a confirmed same-file move.
                    // The source revision still changes because a job owns its original path.
                    conn.execute(
                        "UPDATE documents SET source_rev=source_rev+1,active_gen=NULL,text_state='pending',
                         index_error_code=NULL,index_error_msg=NULL,deleted_at=NULL,updated_at=?1 WHERE id=?2",
                        params![now_utc(),id]
                    ).map_err(|e|db_err("更新移动文献版本失败",e))?;
                } else {
                    SqlRepos.revive(conn, id)?;
                    SqlRepos.update_facts(conn, id, file.size_bytes, file.mtime_ms)?;
                }
                conn.execute(
                    "UPDATE documents SET rel_path=?1,rel_path_key=?2,abs_path=?3,abs_path_key=?4,file_name=?5
                     WHERE id=?6 AND (rel_path<>?1 OR abs_path<>?3 OR rel_path_key<>?2 OR abs_path_key<>?4)",
                    params![file.rel_path, path_key(&file.rel_path), file.abs_path, path_key(&file.abs_path),
                        file.rel_path.rsplit('/').next(), id],
                ).map_err(|e| db_err("更新文献路径失败", e))?;
                (id, file)
            }
            Change::Remove(id) => {
                SqlRepos.soft_delete(conn, id)?;
                return Ok(Some(id));
            }
            Change::Identify(id, identity) => {
                set_file_identity(conn, id, identity)?;
                return Ok(None);
            }
        };
        set_file_identity(conn, id, &file.identity)?;
        crate::jobs::enqueue(conn, id, 10)?;
        Ok(Some(id))
    }
}

pub fn scan_root(db: &Db, id: i64, path: &Path) -> Result<ScanOutcome, ApiError> {
    scan_root_with_now(db, id, path, clock_ms())
}

pub(crate) fn clock_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub fn scan_root_with_now(
    db: &Db,
    id: i64,
    path: &Path,
    now_ms: i64,
) -> Result<ScanOutcome, ApiError> {
    scan_incremental(db, id, path, now_ms, |_| {})
}

pub(crate) fn scan_incremental(
    db: &Db,
    id: i64,
    path: &Path,
    now_ms: i64,
    on_commit: impl FnMut(&[i64]),
) -> Result<ScanOutcome, ApiError> {
    scan_checked(db, id, path, now_ms, None, on_commit)
}

pub(crate) fn scan_checked(
    db: &Db,
    id: i64,
    path: &Path,
    now_ms: i64,
    probe: Option<&crate::jobs::store::Job>,
    mut on_commit: impl FnMut(&[i64]),
) -> Result<ScanOutcome, ApiError> {
    let guard = root_lock(db, id);
    let _scan = guard
        .lock()
        .map_err(|_| ApiError::internal("扫描锁不可用"))?;
    let normalized = path.to_string_lossy().replace('\\', "/");
    db.with_read(|conn| {
        check_root(conn, id, &normalized)?;
        if let Some(job) = probe {
            crate::jobs::store::ensure_owner(conn, job)?;
        }
        Ok(())
    })?;
    let started = Instant::now();
    let inventory = inventory(path, now_ms, probe)?;
    let walk_us = started.elapsed().as_micros() as u64;
    let existing = db.with_read(|conn| SqlRepos.facts_by_root(conn, id))?;
    let changes = reconcile(
        &existing,
        &inventory.found,
        &inventory.settling,
        inventory.incomplete,
    );
    if inventory.incomplete {
        tracing::warn!(root_id = id, "未能读取所有文件，本轮保留未确认的文献");
    }
    let diff_us = started.elapsed().as_micros() as u64 - walk_us;

    let mut outcome = ScanOutcome {
        scanned: inventory.found.len() + inventory.settling.len(),
        added: changes.insert.len(),
        updated: changes.update.len() + changes.moved.len(),
        revived: changes.revive.len(),
        removed: changes.remove.len(),
        changed_ids: Vec::new(),
        retry_in: inventory.retry_in,
        settling: inventory.settling.len(),
        incomplete: inventory.incomplete,
    };
    let work: Vec<_> = changes
        .remove
        .iter()
        .copied()
        .map(Change::Remove)
        .chain(
            changes
                .update
                .iter()
                .map(|(doc, f)| Change::Update(*doc, f, UpdateKind::Content)),
        )
        .chain(
            changes
                .moved
                .iter()
                .map(|(doc, f)| Change::Update(*doc, f, UpdateKind::Move)),
        )
        .chain(changes.revive.iter().map(|(doc, f)| {
            let kind = if changes.reused.contains(doc) {
                UpdateKind::ReusedPath
            } else {
                UpdateKind::Content
            };
            Change::Update(*doc, f, kind)
        }))
        .chain(changes.insert.iter().map(Change::New))
        .chain(
            changes
                .identify
                .iter()
                .map(|(doc, identity)| Change::Identify(*doc, identity)),
        )
        .collect();
    for batch in work.chunks(WRITE_BATCH) {
        let begin = Instant::now();
        let mut ids = Vec::with_capacity(batch.len());
        db.transaction(|tx| {
            check_root(tx, id, &normalized)?;
            for change in batch {
                if let Some(doc_id) = change.apply(tx, id, &changes.displaced)? {
                    if matches!(change, Change::Update(old, _, UpdateKind::ReusedPath) if *old != doc_id) {
                        outcome.revived -= 1;
                        outcome.added += 1;
                    }
                    ids.push(doc_id);
                }
            }
            Ok(())
        })?;
        tracing::debug!(
            root_id = id,
            records = batch.len(),
            elapsed_us = begin.elapsed().as_micros() as u64,
            "扫描批次已提交"
        );
        if !ids.is_empty() {
            on_commit(&ids);
            outcome.changed_ids.extend(ids);
        }
    }
    tracing::info!(
        root_id = id, walk_us, diff_us, write_us = started.elapsed().as_micros() as u64 - walk_us - diff_us,
        scanned=outcome.scanned, added=outcome.added, updated=outcome.updated,
        revived=outcome.revived, removed=outcome.removed, at=%now_utc(), "扫描完成"
    );
    Ok(outcome)
}

/// 供命令层复用的根路径校验。
pub fn ensure_root_dir(path: &str) -> Result<PathBuf, ApiError> {
    let p = PathBuf::from(path);
    if !p.exists() {
        return Err(ApiError::new(ApiErrorCode::NotFound, "找不到该目录", false)
            .with_detail(path.to_string()));
    }
    if !p.is_dir() {
        return Err(ApiError::new(ApiErrorCode::InvalidArg, "参数不合法", false)
            .with_detail(format!("{path} 不是目录")));
    }
    // 只读探测：能列目录才认为有权限（Windows 上目录属性 ≠ 访问权）。
    if std::fs::read_dir(&p).is_err() {
        return Err(
            ApiError::new(ApiErrorCode::Permission, "没有访问权限", false)
                .with_detail(path.to_string()),
        );
    }
    Ok(p)
}
