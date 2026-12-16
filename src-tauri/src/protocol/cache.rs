//! Bounded file handles and recent spans. The global lock protects metadata
//! only. Each file has its own seek lock, and hits copy from immutable spans
//! after the metadata lock has been released.
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

#[cfg(test)]
use super::read_span;
use super::RANGE_MAX_BYTES;

#[derive(Debug, thiserror::Error)]
#[error("读取期间文档已更改，请重新打开")]
pub(super) struct SourceChanged;

/// 句柄缓存上限：同时最多保持 4 本书的已打开句柄。
pub const MAX_DOCS: usize = 4;

/// 段缓存总字节上限（跨所有文档共享）。
pub const MAX_SEG_BYTES: usize = 16 * 1024 * 1024;

/// 单本文档的段条数上限。只有字节上限不够：大量几十字节的小段会让条目数（而非字节数）无界。
pub const MAX_SEGS_PER_DOC: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Fingerprint {
    size: u64,
    identity: u64,
}

impl Fingerprint {
    fn read(file: &std::fs::File) -> std::io::Result<Self> {
        Self::read_identified(file).map(|(fp, _)| fp)
    }

    fn read_identified(file: &std::fs::File) -> std::io::Result<(Self, String)> {
        let current = crate::index::file_identity_from_handle(file)?;
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        current.hash(&mut hasher);
        let fp = Self {
            size: file.metadata()?.len(),
            identity: hasher.finish(),
        };
        Ok((fp, current))
    }
}

/// 当前数据库快照的路径和打开文件的指纹。缓存命中也须校验两者。
#[derive(Debug, Clone)]
pub struct Source {
    doc_id: i64,
    pub path: PathBuf,
    pub size: u64,
    fp: Fingerprint,
    identity: String,
}

impl Source {
    pub fn etag(&self) -> String {
        format!("\"{:016x}-{:x}\"", self.fp.identity, self.size)
    }

    pub fn is_current(&self) -> bool {
        std::fs::File::open(&self.path)
            .and_then(|f| Fingerprint::read(&f))
            .is_ok_and(|fp| fp == self.fp)
    }
}

/// 保留查库失败、文件读取失败与文件身份变化的独立语义。
#[derive(Debug)]
pub enum SourceError {
    /// 查库失败 -> status_for_lookup_error（404/403/423/400/500）。
    Lookup(crate::error::ApiError),
    /// 打开文件 / 读元数据失败 -> status_for_io_error（410/403/423/500）。
    /// 带上路径：处理器要用同一条 io_error_reason 文案（含是哪个库根下的文件）。
    Io(PathBuf, std::io::Error),
    /// 文件名被另一个对象占用，等待文献库核对移动和替换。
    Replaced,
}

/// 缓存命中统计。只给单测与 debug 日志用，不上报、不落盘。
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct CacheStats {
    /// 复用同路径同指纹句柄的次数。
    pub doc_hits: u64,
    /// 插入或替换句柄的次数。
    pub doc_misses: u64,
    /// 段缓存命中次数。
    pub seg_hits: u64,
    /// 段缓存未命中（真读盘）的次数。
    pub seg_misses: u64,
    /// 因指纹变化而重开句柄的次数。
    pub invalidations: u64,
}

struct Segment {
    start: u64,
    bytes: Arc<Vec<u8>>,
    tick: u64,
}

impl Segment {
    fn end(&self) -> u64 {
        self.start + self.bytes.len() as u64
    }

    /// 包含关系即命中：PDF.js 会重发同一段，也会发落在同一段内的更小段。
    fn covers(&self, start: u64, len: u64) -> bool {
        start >= self.start && start.saturating_add(len) <= self.end()
    }
}

struct DocEntry {
    doc_id: i64,
    path: PathBuf,
    file: Arc<Mutex<std::fs::File>>,
    fp: Fingerprint,
    tick: u64,
    segs: Vec<Segment>,
}

struct Inner {
    max_docs: usize,
    max_seg_bytes: usize,
    docs: Vec<DocEntry>,
    tick: u64,
    stats: CacheStats,
}

pub struct DocCache {
    inner: Mutex<Inner>,
}

impl Default for DocCache {
    fn default() -> Self {
        Self::new()
    }
}

impl DocCache {
    pub fn new() -> Self {
        Self::with_limits(MAX_DOCS, MAX_SEG_BYTES)
    }

    /// 自定义上限：只给单测用（用小上限跑同一套淘汰逻辑，不必造几十 MiB 的临时文件）。
    pub fn with_limits(max_docs: usize, max_seg_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(Inner {
                max_docs: max_docs.max(1),
                max_seg_bytes,
                docs: Vec::new(),
                tick: 0,
                stats: CacheStats::default(),
            }),
        }
    }

    #[cfg(test)]
    pub fn source_at(&self, doc_id: i64, path: PathBuf) -> Result<Source, SourceError> {
        self.source_registered(doc_id, path, None)
    }

    /// Check the same opened handle used for the cache fingerprint. During a
    /// rename, the path can point to another registered book before the next
    /// watcher scan. Reject it before installing a handle or reading any bytes.
    pub(crate) fn source_registered(
        &self,
        doc_id: i64,
        path: PathBuf,
        registered: Option<&str>,
    ) -> Result<Source, SourceError> {
        let (opened, fp, identity) = open_with_fingerprint(&path).map_err(|err| {
            self.invalidate(doc_id);
            SourceError::Io(path.clone(), err)
        })?;
        if !crate::index::source::matches_registered_object(registered, &identity) {
            self.invalidate(doc_id);
            return Err(SourceError::Replaced);
        }
        let mut inner = self.lock();
        inner.tick += 1;
        let tick = inner.tick;
        if let Some(idx) = inner.docs.iter().position(|d| d.doc_id == doc_id) {
            if inner.docs[idx].path == path && inner.docs[idx].fp == fp {
                inner.docs[idx].tick = tick;
                inner.stats.doc_hits += 1;
                return Ok(Source {
                    doc_id,
                    path,
                    size: fp.size,
                    fp,
                    identity,
                });
            }
            inner.stats.invalidations += 1;
        }
        inner.stats.doc_misses += 1;
        inner.install(doc_id, path.clone(), opened, fp);
        Ok(Source {
            doc_id,
            path,
            size: fp.size,
            fp,
            identity,
        })
    }

    // Legacy fixture helper. Production must resolve the current path even on hits.
    #[cfg(test)]
    pub fn source<F>(&self, doc_id: i64, lookup: F) -> Result<Source, SourceError>
    where
        F: FnOnce() -> Result<PathBuf, crate::error::ApiError>,
    {
        let cached = self
            .lock()
            .docs
            .iter()
            .find(|d| d.doc_id == doc_id)
            .map(|d| d.path.clone());
        if let Some(path) = cached {
            if let Ok(source) = self.source_at(doc_id, path) {
                return Ok(source);
            }
        }
        self.source_at(doc_id, lookup().map_err(SourceError::Lookup)?)
    }

    pub fn read(&self, source: &Source, start: u64, len: u64) -> std::io::Result<Vec<u8>> {
        let mut inner = self.lock();
        let Some(idx) = inner
            .docs
            .iter()
            .position(|d| d.doc_id == source.doc_id && d.path == source.path && d.fp == source.fp)
        else {
            drop(inner);
            // A concurrent eviction can force a reopen between lookup and
            // read. Check the reopened handle, even if another rename could
            // put the original path back before is_current() runs.
            let mut file = std::fs::File::open(&source.path)?;
            let current = crate::index::file_identity_from_handle(&file)?;
            if !crate::index::source::matches_registered_object(Some(&source.identity), &current) {
                return Err(std::io::Error::other(SourceChanged));
            }
            return read_from(&mut file, start, len);
        };
        inner.tick += 1;
        let tick = inner.tick;
        inner.docs[idx].tick = tick;
        if let Some((seg_idx, offset)) = find_covering(&inner.docs[idx].segs, start, len) {
            let seg = &mut inner.docs[idx].segs[seg_idx];
            seg.tick = tick;
            let bytes = Arc::clone(&seg.bytes);
            inner.stats.seg_hits += 1;
            drop(inner);
            return Ok(bytes[offset..offset + len as usize].to_vec());
        }

        let file = Arc::clone(&inner.docs[idx].file);
        let max = inner.max_seg_bytes.min(RANGE_MAX_BYTES as usize);
        inner.stats.seg_misses += 1;
        drop(inner);

        let bytes = {
            let mut file = file
                .lock()
                .map_err(|_| std::io::Error::other("PDF 文件锁不可用"))?;
            let bytes = read_from(&mut file, start, len)?;
            if Fingerprint::read(&file)? != source.fp {
                return Err(std::io::Error::other(SourceChanged));
            }
            bytes
        };
        // Admission must happen before allocation. A full non-range response
        // may be hundreds of MiB, yet none of it can enter a segment.
        if !bytes.is_empty() && bytes.len() <= max {
            let segment = Arc::new(bytes.clone());
            let mut inner = self.lock();
            if let Some(idx) = inner.docs.iter().position(|d| Arc::ptr_eq(&d.file, &file)) {
                inner.store_segment(idx, start, segment);
            }
        }
        Ok(bytes)
    }

    pub fn stats(&self) -> CacheStats {
        self.lock().stats
    }

    pub fn invalidate(&self, doc_id: i64) {
        self.evict_doc(doc_id);
    }

    pub fn clear(&self) {
        self.lock().docs.clear();
    }

    /// (已缓存句柄数, 段缓存字节数)：给单测校验「有界」用。
    pub fn retained(&self) -> (usize, usize) {
        let inner = self.lock();
        (inner.docs.len(), inner.seg_bytes())
    }

    fn evict_doc(&self, doc_id: i64) {
        let mut inner = self.lock();
        inner.docs.retain(|d| d.doc_id != doc_id);
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        // 中毒说明有线程在持锁时 panic：缓存只是加速层，继续用一个可能不一致的状态仍然安全
        // （每次读取都会重新校验指纹），直接恢复比让 pdf:// 整体挂掉更合理。
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Inner {
    fn seg_bytes(&self) -> usize {
        self.docs
            .iter()
            .flat_map(|d| d.segs.iter())
            .map(|s| s.bytes.len())
            .sum()
    }

    fn install(&mut self, doc_id: i64, path: PathBuf, file: std::fs::File, fp: Fingerprint) {
        let tick = self.tick;
        let file = Arc::new(Mutex::new(file));
        if let Some(idx) = self.docs.iter().position(|d| d.doc_id == doc_id) {
            if self.docs[idx].fp != fp || self.docs[idx].path != path {
                // 指纹变了：旧段对应的字节不再可信。
                self.docs[idx].segs.clear();
            }
            let doc = &mut self.docs[idx];
            doc.path = path;
            doc.file = file;
            doc.fp = fp;
            doc.tick = tick;
            return;
        }

        while self.docs.len() >= self.max_docs {
            if !self.evict_oldest_doc() {
                break;
            }
        }
        self.docs.push(DocEntry {
            doc_id,
            path,
            file,
            fp,
            tick,
            segs: Vec::new(),
        });
    }

    fn store_segment(&mut self, idx: usize, start: u64, bytes: Arc<Vec<u8>>) {
        let single_cap = self.max_seg_bytes.min(RANGE_MAX_BYTES as usize);
        if bytes.is_empty() || bytes.len() > single_cap {
            return;
        }

        // 新段完全覆盖的旧段先删掉，否则同一段会被重复计费。
        let new_end = start + bytes.len() as u64;
        self.docs[idx]
            .segs
            .retain(|s| !(s.start >= start && s.end() <= new_end));

        while self.seg_bytes() + bytes.len() > self.max_seg_bytes {
            if !self.evict_oldest_segment() {
                return;
            }
        }
        while self.docs[idx].segs.len() >= MAX_SEGS_PER_DOC {
            if !self.evict_oldest_segment_in(idx) {
                break;
            }
        }

        let tick = self.tick;
        self.docs[idx].segs.push(Segment { start, bytes, tick });
    }

    fn evict_oldest_doc(&mut self) -> bool {
        let Some((idx, _)) = self
            .docs
            .iter()
            .enumerate()
            .map(|(i, d)| (i, d.tick))
            .min_by_key(|(_, t)| *t)
        else {
            return false;
        };
        self.docs.remove(idx);
        true
    }

    fn evict_oldest_segment(&mut self) -> bool {
        let mut victim: Option<(usize, usize, u64)> = None;
        for (di, doc) in self.docs.iter().enumerate() {
            for (si, seg) in doc.segs.iter().enumerate() {
                if victim.is_none_or(|(_, _, t)| seg.tick < t) {
                    victim = Some((di, si, seg.tick));
                }
            }
        }
        match victim {
            Some((di, si, _)) => {
                self.docs[di].segs.remove(si);
                true
            }
            None => false,
        }
    }

    fn evict_oldest_segment_in(&mut self, idx: usize) -> bool {
        let Some(si) = self.docs[idx]
            .segs
            .iter()
            .enumerate()
            .min_by_key(|(_, s)| s.tick)
            .map(|(i, _)| i)
        else {
            return false;
        };
        self.docs[idx].segs.remove(si);
        true
    }
}

fn find_covering(segs: &[Segment], start: u64, len: u64) -> Option<(usize, usize)> {
    segs.iter()
        .enumerate()
        .find(|(_, s)| s.covers(start, len))
        .map(|(i, s)| (i, (start - s.start) as usize))
}

/// 打开文件并用「句柄自身的元数据」做指纹：stat 与 open 之间被改写也不会记错指纹。
fn open_with_fingerprint(
    path: &std::path::Path,
) -> std::io::Result<(std::fs::File, Fingerprint, String)> {
    let file = std::fs::File::open(path)?;
    let (fp, identity) = Fingerprint::read_identified(&file)?;
    Ok((file, fp, identity))
}

/// 与 read_span 同一套读取语义，只是复用已打开的句柄（省掉每次 File::open）。
fn read_from(file: &mut std::fs::File, start: u64, len: u64) -> std::io::Result<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};

    file.seek(SeekFrom::Start(start))?;
    let mut buf = vec![0u8; len as usize];
    let mut filled = 0usize;
    while filled < buf.len() {
        let read = file.read(&mut buf[filled..])?;
        if read == 0 {
            break;
        }
        filled += read;
    }
    buf.truncate(filled);
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::path::Path;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("legere-cache-{}-{tag}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("建临时目录");
        dir
    }

    fn write_file(dir: &Path, name: &str, bytes: &[u8]) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, bytes).expect("写临时文件");
        path
    }

    fn pattern(len: usize, seed: u8) -> Vec<u8> {
        (0..len).map(|i| seed.wrapping_add(i as u8)).collect()
    }

    #[test]
    fn second_read_hits_segment_cache_with_identical_bytes() {
        let dir = temp_dir("hit");
        let payload = pattern(200 * 1024, 7);
        let path = write_file(&dir, "book.pdf", &payload);

        let cache = DocCache::new();
        let lookups = Cell::new(0u32);
        let src = cache
            .source(7, || {
                lookups.set(lookups.get() + 1);
                Ok(path.clone())
            })
            .expect("解析来源");
        assert_eq!(src.size, payload.len() as u64);
        assert_eq!(lookups.get(), 1);

        let first = cache.read(&src, 1000, 4096).expect("首次读");
        let second = cache.read(&src, 1000, 4096).expect("二次读");
        assert_eq!(
            first,
            payload[1000..5096].to_vec(),
            "首次读必须等于磁盘字节"
        );
        assert_eq!(second, first, "二次读命中缓存且字节一致");

        let stats = cache.stats();
        assert_eq!(stats.seg_misses, 1, "首次读应未命中");
        assert_eq!(stats.seg_hits, 1, "二次读应命中");
        assert_eq!(stats.doc_misses, 1, "首次解析必须查库");

        // 落在同一段内的小段同样命中，不发生额外读盘。
        assert_eq!(
            cache.read(&src, 1200, 16).expect("子段读"),
            payload[1200..1216].to_vec()
        );
        assert_eq!(cache.stats().seg_hits, 2);

        // 同一本书的第二个请求不应再查库：路径 + 指纹仍有效。
        let again = cache
            .source(7, || {
                lookups.set(lookups.get() + 1);
                Ok(path.clone())
            })
            .expect("再次解析来源");
        assert_eq!(again.size, payload.len() as u64);
        assert_eq!(lookups.get(), 1, "命中句柄缓存时不得再查库");
        assert_eq!(cache.stats().doc_hits, 1);
        assert_eq!(cache.read(&again, 1000, 4096).expect("复读"), first);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn rewritten_file_invalidates_cache_and_returns_fresh_bytes() {
        let dir = temp_dir("rewrite");
        let old = pattern(64 * 1024, 0xAA);
        let path = write_file(&dir, "book.pdf", &old);

        let cache = DocCache::new();
        let src = cache.source(3, || Ok(path.clone())).expect("解析来源");
        let stale = cache.read(&src, 0, 1024).expect("读旧文件");
        assert_eq!(stale, old[..1024].to_vec());

        // 改写：连长度一起变，size 与 mtime 两个维度都变。
        let fresh = pattern(72 * 1024, 0x11);
        std::fs::write(&path, &fresh).expect("改写文件");

        let src2 = cache
            .source(3, || Ok(path.clone()))
            .expect("改写后重新解析");
        assert_eq!(src2.size, fresh.len() as u64, "长度必须取改写后的");
        assert_eq!(cache.stats().invalidations, 1, "指纹变化必须触发重开");
        let bytes = cache.read(&src2, 0, 1024).expect("读新文件");
        assert_eq!(bytes, fresh[..1024].to_vec(), "必须返回新字节");
        assert_ne!(bytes, stale, "绝不返回陈旧字节");

        // 旧 Source 的指纹已失效：不会再从旧段里取字节。
        let via_old = cache.read(&src, 0, 1024).expect("旧来源读取");
        assert_eq!(via_old, fresh[..1024].to_vec());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn lru_eviction_keeps_bounds_without_panic() {
        let dir = temp_dir("lru");
        let payload = pattern(8 * 1024, 0x33);
        let paths: Vec<PathBuf> = (1..=4)
            .map(|i| write_file(&dir, &format!("book{i}.pdf"), &payload))
            .collect();

        // 句柄上限 2 本：装第 3/4 本时按 LRU 淘汰最早用的那本。
        let cache = DocCache::with_limits(2, 8 * 1024);
        let mut sources = Vec::new();
        for (i, path) in paths.iter().enumerate() {
            let doc_id = i as i64 + 1;
            let src = cache.source(doc_id, || Ok(path.clone())).expect("解析来源");
            assert_eq!(cache.read(&src, 0, 1024).expect("读").len(), 1024);
            sources.push(src);
        }
        assert_eq!(cache.retained().0, 2, "句柄数必须 <= max_docs");
        assert!(cache.retained().1 <= 8 * 1024, "段缓存字节必须 <= 预算");
        assert_eq!(cache.stats().doc_misses, 4);

        // 被淘汰的第一本要重新查库，且字节仍然正确。
        let lookups = Cell::new(0u32);
        let again = cache
            .source(1, || {
                lookups.set(lookups.get() + 1);
                Ok(paths[0].clone())
            })
            .expect("重新解析来源");
        assert_eq!(lookups.get(), 1, "被淘汰的句柄必须重新查库");
        assert_eq!(
            cache.read(&again, 0, 1024).expect("读"),
            payload[..1024].to_vec()
        );
        assert_eq!(cache.retained().0, 2);

        // 段预算不足时按 LRU 淘汰，不留超限状态。
        let tight = DocCache::with_limits(4, 4096);
        let a = tight.source(1, || Ok(paths[0].clone())).expect("解析 a");
        let b = tight.source(2, || Ok(paths[1].clone())).expect("解析 b");
        tight.read(&a, 0, 3000).expect("读 a");
        tight.read(&b, 0, 3000).expect("读 b");
        assert!(tight.retained().1 <= 4096, "总字节必须 <= 预算");
        // a 的段已被挤掉：再读是一次真实读盘，字节仍正确。
        let before = tight.stats().seg_misses;
        assert_eq!(
            tight.read(&a, 0, 3000).expect("复读 a"),
            payload[..3000].to_vec()
        );
        assert_eq!(tight.stats().seg_misses, before + 1);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn blocked_file_does_not_serialize_other_documents() {
        use std::{
            sync::mpsc,
            time::{Duration, Instant},
        };
        let dir = temp_dir("parallel");
        let cache = Arc::new(DocCache::new());
        let a = cache
            .source_at(1, write_file(&dir, "a.pdf", b"first"))
            .unwrap();
        let b = cache
            .source_at(2, write_file(&dir, "b.pdf", b"other"))
            .unwrap();
        let file = cache.lock().docs[0].file.clone();
        let gate = file.lock().unwrap();
        let worker = cache.clone();
        let first = std::thread::spawn(move || worker.read(&a, 0, 5));
        // The first reader must have reached the file gate. Starting both
        // at once could pass simply because the independent read won the race.
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut at_gate = false;
        while Instant::now() < deadline {
            if cache
                .inner
                .try_lock()
                .is_ok_and(|s| s.stats.seg_misses == 1)
            {
                at_gate = true;
                break;
            }
            std::thread::yield_now();
        }
        let (tx, rx) = mpsc::channel();
        let worker = cache.clone();
        let second = std::thread::spawn(move || tx.send(worker.read(&b, 0, 5)).unwrap());
        let before_release = rx.recv_timeout(Duration::from_secs(2));
        drop(gate);
        assert_eq!(first.join().unwrap().unwrap(), b"first");
        second.join().unwrap();
        assert!(at_gate, "blocked file must release the shared lock");
        assert_eq!(before_release.unwrap().unwrap(), b"other");
        drop(cache);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn same_size_and_mtime_replacement_changes_etag() {
        let dir = temp_dir("replacement");
        let path = write_file(&dir, "same.pdf", b"one");
        let modified = std::fs::metadata(&path).unwrap().modified().unwrap();
        let cache = DocCache::new();
        let a = cache.source_at(8, path.clone()).unwrap();
        assert_eq!(cache.read(&a, 0, 3).unwrap(), b"one");
        let replacement = write_file(&dir, "new.pdf", b"two");
        std::fs::File::options()
            .write(true)
            .open(&replacement)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        std::fs::rename(replacement, &path).unwrap();
        let b = cache.source_at(8, path).unwrap();
        assert_ne!(a.etag(), b.etag());
        assert!(!a.is_current());
        assert_eq!(cache.read(&b, 0, 3).unwrap(), b"two");
        cache.invalidate(8);
        assert_eq!(cache.retained(), (0, 0));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn oversized_span_is_not_cached() {
        let dir = temp_dir("oversize");
        let payload = pattern(RANGE_MAX_BYTES as usize + 4096, 0x5A);
        let path = write_file(&dir, "big.pdf", &payload);

        let cache = DocCache::new();
        let src = cache.source(11, || Ok(path.clone())).expect("解析来源");
        let over = cache
            .read(&src, 0, RANGE_MAX_BYTES + 1)
            .expect("读超限跨度");
        assert_eq!(over.len() as u64, RANGE_MAX_BYTES + 1);
        assert_eq!(cache.retained().1, 0, "单段超过 RANGE_MAX_BYTES 不缓存");

        let ok = cache.read(&src, 0, RANGE_MAX_BYTES).expect("读上限跨度");
        assert_eq!(ok.len() as u64, RANGE_MAX_BYTES);
        assert_eq!(cache.retained().1 as u64, RANGE_MAX_BYTES);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn error_paths_keep_their_existing_semantics() {
        let dir = temp_dir("errors");
        let payload = pattern(4096, 0x77);
        let path = write_file(&dir, "book.pdf", &payload);

        let cache = DocCache::new();

        // 查库失败：仍然走 status_for_lookup_error。
        let missing_doc = cache.source(1, || {
            Err(crate::error::ApiError::new(
                crate::error::ApiErrorCode::NotFound,
                "找不到该文献",
                false,
            ))
        });
        let err = missing_doc.expect_err("查库失败必须向上抛");
        match err {
            SourceError::Lookup(ref api) => {
                assert_eq!(crate::protocol::status_for_lookup_error(api), 404)
            }
            SourceError::Io(_, other) => panic!("查库失败被误判为 IO 错误: {other}"),
            SourceError::Replaced => panic!("查库失败被误判为文件替换"),
        }

        // 库里有记录但磁盘上没有：IO NotFound -> 410（与 read_span 的失败路径一致）。
        let absent = dir.join("nope.pdf");
        let err = cache
            .source(2, || Ok(absent.clone()))
            .expect_err("文件缺失必须向上抛");
        match err {
            SourceError::Io(io_path, io) => {
                assert_eq!(io_path, absent, "错误文案要带真实路径");
                assert_eq!(io.kind(), std::io::ErrorKind::NotFound);
                assert_eq!(crate::protocol::status_for_io_error(&io), 410);
            }
            SourceError::Lookup(_) => panic!("文件缺失被误判为查库失败"),
            SourceError::Replaced => panic!("文件缺失被误判为文件替换"),
        }

        // 0 长度与越界 start：与 read_span 逐字节一致，不 panic。
        let src = cache.source(3, || Ok(path.clone())).expect("解析来源");
        assert_eq!(
            cache.read(&src, 0, 0).expect("0 长度"),
            read_span(&path, 0, 0).expect("基准")
        );
        let beyond = payload.len() as u64 + 512;
        assert_eq!(
            cache.read(&src, beyond, 16).expect("越界 start"),
            read_span(&path, beyond, 16).expect("基准越界")
        );
        assert!(cache.read(&src, beyond, 16).expect("越界 start").is_empty());

        // 缓存后被删除：条目作废，绝不返回旧段字节。
        std::fs::remove_file(&path).expect("删除文件");
        let err = cache
            .source(3, || Ok(path.clone()))
            .expect_err("文件删除后必须失败");
        assert!(matches!(err, SourceError::Io(..)));
        assert_eq!(cache.retained().0, 0, "失败的条目必须被清掉");

        std::fs::remove_dir_all(&dir).ok();
    }
}
