//! 同一库根的手动刷新和文件通知共用一次增量扫描。
//! 文件树遍历和身份识别均在写锁外，只有一个小批次的变更和持久入队共享事务。
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};

use crate::db::repo::{path_key, set_file_identity, DocFact, DocumentRepo, NewDocument, SqlRepos};
use crate::db::{db_err, io_err, now_utc, Db};
use crate::error::{ApiError, ApiErrorCode};
use crate::index::source::{same_saved_file, stable_file_key, FileVersion};

const SETTLE_MS: i64 = 2_000;
const WRITE_BATCH: usize = 64;
const MAX_CLOCK_SKEW_MS: i64 = 5 * 60_000;
const SETTLE: Duration = Duration::from_millis(SETTLE_MS as u64);

// For a freshly observed version on a machine with a corrected clock, never
// schedule the worker years in the future. It revalidates the whole version
// when it takes the job. Small skews keep the usual mtime-based protection.
pub(crate) fn settle_deadline(mtime: i64, now: i64) -> i64 {
    let base = if mtime.saturating_sub(now) > MAX_CLOCK_SKEW_MS {
        now
    } else {
        mtime
    };
    base.saturating_add(SETTLE_MS)
}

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
    future: Vec<FoundFile>,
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
            // A due probe normally passed mtime + SETTLE_MS. A corrected
            // deadline may expire while mtime is still in the future and
            // cannot verify a replacement of equal length and timestamp.
            let due_here = due.is_some_and(|job| {
                version.mtime <= now_ms
                    && job.path == path
                    && job.size == version.size
                    && job.mtime == version.mtime
            });
            let skewed = age < -MAX_CLOCK_SKEW_MS;
            if !skewed && age < SETTLE_MS && !due_here {
                result
                    .settling
                    .insert(path_key(&rel_path), version.identity);
                let delay =
                    Duration::from_millis(SETTLE_MS.saturating_sub(age).clamp(100, 60_000) as u64);
                result.retry_in = Some(result.retry_in.map_or(delay, |old| old.min(delay)));
                continue;
            }
            let file = FoundFile {
                rel_path,
                abs_path: path.to_string_lossy().replace('\\', "/"),
                size_bytes: version.size,
                mtime_ms: version.mtime,
                identity: version.identity,
            };
            // A move probe may refer to the old native identity at the same
            // path. Size and mtime alone cannot confirm a future-dated file.
            if skewed {
                result.future.push(file);
            } else {
                result.found.push(file);
            }
        }
    }
    Ok(result)
}

// Only anomalous timestamps need cross-scan state. Keep a rotating window of
// fingerprints, not paths or per-library snapshots. Nothing is written to disk.
const FUTURE_BATCH: usize = 512;
const FUTURE_ROOTS: usize = 64;
const ROOT_WINDOW: Duration = Duration::from_secs(120);

struct FutureBatch {
    admitted: Instant,
    observed: Instant,
    cursor: usize,
    whole: Option<[u8; 32]>,
    versions: HashSet<[u8; 32]>,
}

#[derive(Default)]
pub(crate) struct FutureFiles(Mutex<HashMap<i64, FutureBatch>>);

impl FutureFiles {
    fn settle(
        &self,
        root: i64,
        existing: &[DocFact],
        inventory: &mut Inventory,
        now_ms: i64,
        started: Instant,
        finished: Instant,
    ) {
        // root_lock serializes this root. Never hold the shared lock while
        // inspecting files, hashing identities or waiting on a database.
        let mut roots = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let previous = roots.remove(&root);
        // A removed or offline root may never call settle again.
        roots.retain(|_, p| finished.saturating_duration_since(p.observed) < ROOT_WINDOW);
        drop(roots);
        if inventory.future.is_empty() {
            return;
        }

        let known: HashSet<_> = existing
            .iter()
            .filter(|f| {
                f.deleted_at.is_none() && f.mtime_ms.saturating_sub(now_ms) > MAX_CLOCK_SKEW_MS
            })
            .map(|f| {
                (
                    &f.abs_path,
                    f.file_identity.as_deref(),
                    f.size_bytes,
                    f.mtime_ms,
                )
            })
            .collect();
        // Count only the interval between walks. A slow first inventory is
        // not proof that the file at the end of the walk was stable.
        let waiting = previous
            .as_ref()
            .filter(|p| started.saturating_duration_since(p.observed) < SETTLE);
        let mut files = Vec::new();
        for file in std::mem::take(&mut inventory.future) {
            let key = (
                &file.abs_path,
                Some(file.identity.as_str()),
                file.size_bytes,
                file.mtime_ms,
            );
            if known.contains(&key) {
                inventory.found.push(file);
                continue;
            }
            let version: [u8; 32] = Sha256::new()
                .chain_update(file.abs_path.as_bytes())
                .chain_update([0])
                .chain_update(file.identity.as_bytes())
                .chain_update([0])
                .chain_update(file.size_bytes.to_le_bytes())
                .chain_update(file.mtime_ms.to_le_bytes())
                .finalize()
                .into();
            files.push((file, version));
        }
        if files.is_empty() {
            return;
        }
        let count = files.len();
        let cursor = previous.as_ref().map_or(0, |p| p.cursor % count);
        let mut whole = None;
        if count > FUTURE_BATCH {
            // A whole library with bad timestamps (including large rename
            // cycles) can settle in two walks regardless of directory order.
            files.sort_unstable_by(|(a, _), (b, _)| a.abs_path.cmp(&b.abs_path));
            let mut hash = Sha256::new();
            for (_, version) in &files {
                hash.update(version);
            }
            let digest = hash.finalize().into();
            let same = previous.as_ref().and_then(|p| p.whole) == Some(digest);
            if same && waiting.is_none() {
                inventory
                    .found
                    .extend(files.into_iter().map(|(file, _)| file));
                return;
            }
            if same || waiting.is_none() {
                whole = Some(digest);
            }
            // A changing file cannot stall every other candidate. Rotate
            // the per-file window when the whole inventory is not stable.
            files.rotate_left(cursor);
        }
        let mut next = FutureBatch {
            admitted: previous.as_ref().map_or(finished, |p| p.admitted),
            observed: waiting.map_or(finished, |p| p.observed),
            cursor,
            whole,
            versions: HashSet::new(),
        };
        let mut delayed = false;
        for (i, (file, version)) in files.into_iter().enumerate() {
            let seen = previous
                .as_ref()
                .is_some_and(|p| p.versions.contains(&version));
            if seen && waiting.is_none() {
                inventory.found.push(file);
                continue;
            }
            // An early watcher notification can invalidate an observation,
            // but must not lend the old deadline to a newly seen version.
            if seen || (waiting.is_none() && next.versions.len() < FUTURE_BATCH) {
                next.versions.insert(version);
                if waiting.is_none() {
                    next.cursor = (cursor + i + 1) % count;
                }
            }
            delayed = true;
            inventory
                .settling
                .insert(path_key(&file.rel_path), file.identity);
        }
        if delayed {
            inventory.retry_in = Some(inventory.retry_in.map_or(SETTLE, |d| d.min(SETTLE)));
            // Preserve the rotation cursor even when an early notification
            // invalidated every member of a busy window. An empty set cannot
            // authorize any version, but restarting at zero would starve later files.
            let mut roots = self.0.lock().unwrap_or_else(|e| e.into_inner());
            if roots.len() == FUTURE_ROOTS {
                // Give a waiting root a turn even when every occupied slot
                // contains a continuously changing file. Never evict a new
                // round simply because several roots alternate every second.
                let oldest = roots
                    .iter()
                    .filter(|(_, p)| finished.saturating_duration_since(p.admitted) >= ROOT_WINDOW)
                    .min_by_key(|(_, p)| p.admitted)
                    .map(|(&id, _)| id);
                let Some(id) = oldest else { return };
                roots.remove(&id);
            }
            roots.insert(root, next);
        }
    }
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
        } else if incomplete {
            // The previous book could have moved into the unreadable subtree.
            // Keep its identity until a complete scan can distinguish that move
            // from an atomic save in place. Both watcher and probe retry partial scans.
            if let Some(old) = occupant.filter(|old| {
                old.deleted_at.is_none()
                    && old
                        .file_identity
                        .as_deref()
                        .is_some_and(|id| stable_file_key(id) != stable_file_key(&file.identity))
            }) {
                protected.insert(old.id);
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

// v1.2 permitted nested roots, but abs_path_key has always been globally
// unique. Preserve the owner already recorded in the library, including a
// missing book that may return with bookmarks. New roots cannot overlap.
fn foreign_paths(
    conn: &Connection,
    id: i64,
    path: &str,
) -> Result<Option<HashSet<String>>, ApiError> {
    let key = path_key(path);
    let prefix = format!("{key}/");
    let fail = |e| db_err("核对旧版库根归属失败", e);
    let mut roots = conn
        .prepare_cached("SELECT path FROM library_roots WHERE id<>?1")
        .map_err(fail)?;
    let mut overlap = false;
    for other in roots
        .query_map([id], |r| r.get::<_, String>(0))
        .map_err(fail)?
    {
        let other = path_key(&other.map_err(fail)?);
        if other == key
            || other.starts_with(&prefix)
            || key.strip_prefix(&other).is_some_and(|s| s.starts_with('/'))
        {
            overlap = true;
            break;
        }
    }
    if !overlap {
        return Ok(None);
    }
    // The binary prefix range uses the existing unique index. This one read
    // prevents repeated scans from scheduling writes for a whole foreign tree.
    let mut stmt = conn
        .prepare_cached(
            "SELECT abs_path_key FROM documents
             WHERE library_root_id<>?1 AND abs_path_key>=?2 AND abs_path_key<?3",
        )
        .map_err(fail)?;
    let rows = stmt
        .query_map(params![id, prefix, format!("{key}0")], |r| r.get(0))
        .map_err(fail)?;
    rows.collect::<Result<_, _>>().map(Some).map_err(fail)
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

// Two legacy watchers may see an unregistered book at the same time.
// Recheck all destinations in one query under the batch's BEGIN IMMEDIATE.
fn competing_claims(
    conn: &Connection,
    root: i64,
    batch: &[Change<'_>],
) -> Result<[bool; WRITE_BATCH], ApiError> {
    let mut taken = [false; WRITE_BATCH];
    let keys: Vec<_> = batch
        .iter()
        .map(|change| match change {
            Change::New(file) | Change::Update(_, file, _) => Some(path_key(&file.abs_path)),
            _ => None,
        })
        .collect();
    if keys.iter().all(Option::is_none) {
        return Ok(taken);
    }
    let json = serde_json::to_string(&keys).map_err(|e| ApiError::internal(e.to_string()))?;
    let fail = |e| db_err("复核重叠库根的文件归属失败", e);
    let mut stmt = conn
        .prepare_cached(
            "SELECT k.key FROM json_each(?1) k CROSS JOIN documents d
             WHERE d.abs_path_key=k.value AND d.library_root_id<>?2",
        )
        .map_err(fail)?;
    for row in stmt
        .query_map(params![json, root], |r| r.get::<_, u32>(0))
        .map_err(fail)?
    {
        let index = row.map_err(fail)? as usize;
        // A move can depend on another move in this batch. Never apply
        // part of a stale reassignment or silently suppress SQL errors.
        if !matches!(batch[index], Change::New(_)) {
            return Err(ApiError::new(
                ApiErrorCode::Busy,
                "文献归属已变化，请重试",
                true,
            ));
        }
        taken[index] = true;
    }
    Ok(taken)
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
    let mut inventory = inventory(path, now_ms, probe)?;
    let walk_us = started.elapsed().as_micros() as u64;
    let (existing, foreign) = crate::db::catalog::snapshot(db, |conn| {
        Ok((
            SqlRepos.facts_by_root(conn, id)?,
            foreign_paths(conn, id, &normalized)?,
        ))
    })?;
    let overlapping = foreign.is_some();
    if let Some(keys) = foreign.filter(|keys| !keys.is_empty()) {
        let keep = |file: &FoundFile| !keys.contains(&path_key(&file.abs_path));
        inventory.found.retain(keep);
        inventory.future.retain(keep);
        let root = path_key(&normalized);
        inventory
            .settling
            .retain(|rel, _| !keys.contains(&format!("{root}/{rel}")));
        if inventory.settling.is_empty() {
            inventory.retry_in = None;
        }
    }
    db.future_files.settle(
        id,
        &existing,
        &mut inventory,
        now_ms,
        started,
        Instant::now(),
    );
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
            let taken = if overlapping {
                competing_claims(tx, id, batch)?
            } else {
                [false; WRITE_BATCH]
            };
            for (change, claimed) in batch.iter().zip(taken) {
                if claimed {
                    outcome.added -= 1;
                    outcome.scanned -= 1;
                    continue;
                }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, identity: &str, size: i64) -> FoundFile {
        FoundFile {
            rel_path: path.into(),
            abs_path: format!("C:/library/{path}"),
            size_bytes: size,
            mtime_ms: 100,
            identity: identity.into(),
        }
    }

    fn active(id: i64, file: FoundFile) -> DocFact {
        DocFact {
            id,
            rel_path_key: path_key(&file.rel_path),
            rel_path: file.rel_path,
            abs_path: file.abs_path,
            size_bytes: file.size_bytes,
            mtime_ms: file.mtime_ms,
            file_identity: Some(file.identity),
            deleted_at: None,
        }
    }

    fn observe(
        state: &FutureFiles,
        root: i64,
        mut files: Vec<FoundFile>,
        start: Instant,
        end: Instant,
    ) -> Inventory {
        for file in &mut files {
            file.mtime_ms = MAX_CLOCK_SKEW_MS + 86_400_000;
        }
        let mut inventory = Inventory {
            future: files,
            ..Inventory::default()
        };
        state.settle(root, &[], &mut inventory, 0, start, end);
        inventory
    }

    #[test]
    fn future_observations_require_two_seconds_between_walks_and_do_not_bridge_a_gap() {
        let state = FutureFiles::default();
        let start = Instant::now();
        let end = start + Duration::from_secs(20);
        let book = || vec![file("a.pdf", "volume-1", 10)];
        assert_eq!(observe(&state, 1, book(), start, end).settling.len(), 1);
        let early = end + SETTLE - Duration::from_millis(1);
        assert!(observe(&state, 1, book(), early, early).found.is_empty());
        observe(&state, 1, vec![], early, early);
        let next = end + SETTLE;
        assert!(observe(&state, 1, book(), next, next).found.is_empty());
        let ready = next + SETTLE;
        assert_eq!(observe(&state, 1, book(), ready, ready).found.len(), 1);
        assert!(state.0.lock().unwrap().is_empty());
    }

    #[test]
    fn a_stable_future_rename_cycle_larger_than_the_window_settles_together() {
        let state = FutureFiles::default();
        let count = FUTURE_BATCH + 1;
        let mut files: Vec<_> = (0..count)
            .map(|i| file(&format!("{i:04}.pdf"), &format!("v-{i}"), 10))
            .collect();
        let start = Instant::now();
        let ready = start + SETTLE;
        let early = ready - Duration::from_millis(1);
        assert!(observe(&state, 1, files.clone(), start, start)
            .found
            .is_empty());
        files.reverse();
        assert!(observe(&state, 1, files.clone(), early, early)
            .found
            .is_empty());
        let settled = observe(&state, 1, files, ready, ready);
        assert_eq!(settled.found.len(), count);
        assert!(settled.retry_in.is_none());
        let existing: Vec<_> = (0..count)
            .map(|i| {
                let mut old = settled.found[i].clone();
                old.identity
                    .clone_from(&settled.found[(i + 1) % count].identity);
                active(i as i64 + 1, old)
            })
            .collect();
        assert_eq!(diff(&existing, &settled.found).moved.len(), count);
    }

    #[test]
    fn early_changes_invalidate_the_whole_future_fingerprint_even_if_reverted() {
        let state = FutureFiles::default();
        let files: Vec<_> = (0..=FUTURE_BATCH)
            .map(|i| file(&format!("{i:04}.pdf"), &format!("v-{i}"), 10))
            .collect();
        let start = Instant::now();
        let ready = start + SETTLE;
        let early = ready - Duration::from_millis(1);
        for changed in [0, FUTURE_BATCH] {
            let root = changed as i64;
            observe(&state, root, files.clone(), start, start);
            let mut modified = files.clone();
            modified[changed].identity = "new-object".into();
            assert!(observe(&state, root, modified, early, early)
                .found
                .is_empty());
            let partial = observe(&state, root, files.clone(), ready, ready);
            assert!(partial.settling.contains_key(&files[changed].rel_path));
            assert!(partial.retry_in.is_some());
            let later = ready + SETTLE;
            let settled = observe(&state, root, files.clone(), later, later);
            assert_eq!(settled.found.len(), files.len());
        }
    }

    #[test]
    fn future_observations_rotate_past_a_full_window_of_unstable_files() {
        let state = FutureFiles::default();
        let mut now = Instant::now();
        for round in 0..3 {
            let mut files: Vec<_> = (0..FUTURE_BATCH)
                .map(|i| file(&format!("a{i}.pdf"), &format!("v-{i}-{round}"), 10))
                .collect();
            files.push(file("z.pdf", "stable", 10));
            if round == 1 {
                files.reverse();
            }
            // Every file in the first window changes before its deadline.
            // Losing the cursor here would repeatedly select the same 512.
            if round > 0 {
                let early = now - SETTLE / 2;
                assert!(observe(&state, 1, files.clone(), early, early)
                    .found
                    .is_empty());
            }
            let inventory = observe(&state, 1, files, now, now);
            if round == 2 {
                assert_eq!(inventory.found.len(), 1);
                assert_eq!(inventory.found[0].rel_path, "z.pdf");
            } else {
                assert!(inventory.found.is_empty());
            }
            assert!(state.0.lock().unwrap()[&1].versions.len() <= FUTURE_BATCH);
            now += SETTLE;
        }
    }

    #[test]
    fn future_observations_bound_active_roots_and_expire_removed_roots() {
        let state = FutureFiles::default();
        let start = Instant::now();
        for round in 0..=1 {
            let now = start + (ROOT_WINDOW / 2) * round;
            for id in 1..=FUTURE_ROOTS as i64 {
                let files = vec![file("a.pdf", &format!("v-{id}-{round}"), 10)];
                assert!(observe(&state, id, files, now, now).found.is_empty());
            }
        }
        let waiting = || vec![file("extra.pdf", "other", 11)];
        let now = start + ROOT_WINDOW;
        assert!(observe(&state, 0, waiting(), now, now).retry_in.is_some());
        assert_eq!(state.0.lock().unwrap().len(), FUTURE_ROOTS);
        let ready = now + SETTLE;
        assert_eq!(observe(&state, 0, waiting(), ready, ready).found.len(), 1);
        let later = ready + ROOT_WINDOW;
        observe(&state, 0, vec![], later, later);
        assert!(state.0.lock().unwrap().is_empty());
    }

    #[test]
    fn incomplete_scan_cannot_transfer_reading_data_to_a_replacement() {
        // The original book moved into a temporarily unreadable directory.
        // A different book already occupies its path, even with matching size/mtime.
        let existing = [
            active(1, file("a.pdf", "volume-1", 10)),
            active(2, file("b.pdf", "volume-2", 20)),
        ];
        let replacement = file("a.pdf", "volume-3", 10);
        let edited = file("b.pdf", "volume-2", 21);
        let added = file("c.pdf", "volume-4", 30);
        let partial = reconcile(
            &existing,
            &[replacement.clone(), edited.clone(), added.clone()],
            &HashMap::new(),
            true,
        );
        assert_eq!(
            partial,
            ScanDiff {
                insert: vec![added],
                update: vec![(2, edited)],
                ..ScanDiff::default()
            }
        );

        // When the directory reappears, only the moved book retains ID 1.
        let moved = file("sub/a.pdf", "volume-1", 10);
        let recovered = diff(&existing[..1], &[replacement.clone(), moved.clone()]);
        assert_eq!(recovered.moved, vec![(1, moved)]);
        assert_eq!(recovered.insert, vec![replacement.clone()]);

        // A complete scan without a move still permits an atomic revision in place.
        let revised = diff(&existing[..1], std::slice::from_ref(&replacement));
        assert_eq!(revised.update, vec![(1, replacement)]);
    }
}
