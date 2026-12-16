// M11 · 全局检索（docs/03 M11、docs/07）。
//
// 关键点（全部为已定契约）：
// - 查询串先 sanitize 去掉 FTS5 语法字符，再用与文档侧同一分词器切分（V-04 对称性）。
// - 不用 snippet()/highlight()：它们作用在分词后的 seg_text 上，会插入空格破坏原文（D06）。
// - 上下文与命中区间在 raw_text 上自算，返回字符索引区间（左闭右开）。

use rusqlite::{params, Connection};
use std::{
    collections::{hash_map::DefaultHasher, HashMap},
    hash::{Hash, Hasher},
    time::{Duration, Instant},
};

use crate::contracts::dto::{
    GlobalSearchHitDto, GlobalSearchPageDto, GlobalSearchParams, GlobalSearchResultDto,
    SearchCountDto, SearchMode,
};
use crate::db::{catalog, db_err, Db};
use crate::error::ApiError;
use crate::index::segment_query;

const CONTEXT_RADIUS: usize = 20;

#[cfg(test)]
mod tests;

/// 只保留文字与数字，去掉 FTS5 语法字符（防止注入与语法错误）。
pub fn sanitize_query(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_alphanumeric() || c.is_whitespace())
        .collect::<String>()
        .trim()
        .to_string()
}

/// 构造 MATCH 表达式：短语模式用引号包裹相邻 token，宽松模式用 AND 连接。
pub fn build_match(tokens: &[String], mode: SearchMode) -> Option<String> {
    if tokens.is_empty() {
        return None;
    }
    match mode {
        SearchMode::Phrase => Some(format!("\"{}\"", tokens.join(" "))),
        SearchMode::Terms => Some(tokens.join(" AND ")),
    }
}

/// 在原文上找命中区间（按 token 逐个定位，大小写不敏感）。
pub fn hit_ranges(raw: &str, tokens: &[String]) -> Vec<(i64, i64)> {
    // Match the tokenizer's contextual lowercase mapping (e.g. Greek final
    // sigma). Only expansions such as İ need a sparse offset correction.
    let lower = raw.to_lowercase();
    let mut extra = Vec::new();
    if lower.chars().count() != raw.chars().count() {
        for (i, ch) in raw.chars().enumerate() {
            for _ in ch.to_lowercase().skip(1) {
                extra.push(i + 1 + extra.len());
            }
        }
    }
    let original = |n: usize| (n - extra.partition_point(|&end| end <= n)) as i64;
    let mut ranges = Vec::new();
    for token in tokens {
        let needle = token.to_lowercase();
        if needle.is_empty() {
            continue;
        }
        let chars = needle.chars().count();
        let mut byte = 0;
        let mut scalar = 0;
        for (offset, _) in lower.match_indices(&needle) {
            let start = scalar + lower[byte..offset].chars().count();
            scalar = start + chars;
            byte = offset + needle.len();
            ranges.push((original(start), original(scalar - 1) + 1));
        }
    }
    ranges.sort_unstable();
    ranges.dedup();
    ranges
}

/// 取包含首个命中的上下文窗口（字符窗口）。
pub fn snippet_for(raw: &str, ranges: &[(i64, i64)]) -> String {
    let Some((first_start, _)) = ranges.first().copied() else {
        return raw.chars().take(CONTEXT_RADIUS * 2).collect();
    };
    let first = first_start.max(0) as usize;
    let start = first.saturating_sub(CONTEXT_RADIUS);
    let mut chars = raw.chars().skip(start);
    let mut out = String::new();
    if start > 0 {
        out.push('…');
    }
    out.extend(chars.by_ref().take(first - start + CONTEXT_RADIUS));
    if chars.next().is_some() {
        out.push('…');
    }
    out.replace(['\n', '\r'], " ")
}

/// 检索与计数使用同一个可见性条件。覆盖索引只从 page_text 读取四个整数，
/// 并把正文读取推迟到分页和每书前 k 页的选择完成后。
const MATCHED: &str = "
    FROM page_fts
    JOIN page_text AS t INDEXED BY idx_page_text_match ON t.id=page_fts.rowid
    JOIN documents AS d ON d.id=t.document_id AND d.active_gen=t.generation
    JOIN index_generations AS g ON g.document_id=d.id AND g.generation=d.active_gen
        AND g.source_rev=d.source_rev AND g.state='published'
    JOIN library_roots AS r ON r.id=d.library_root_id AND r.enabled=1
    WHERE page_fts MATCH ?1 AND d.deleted_at IS NULL AND d.text_state='indexed'
        AND (?2 IS NULL OR d.library_root_id IN (SELECT value FROM json_each(?2)))";

struct Query {
    expression: String,
    tokens: Vec<String>,
    roots: Option<String>,
}

impl Query {
    fn new(params: &GlobalSearchParams) -> Result<Option<Self>, ApiError> {
        let tokens = segment_query(&sanitize_query(&params.query));
        let Some(expression) = build_match(&tokens, params.mode) else {
            return Ok(None);
        };
        let roots = params
            .root_ids
            .as_ref()
            .filter(|v| !v.is_empty())
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| ApiError::internal(e.to_string()))?;
        Ok(Some(Self {
            expression,
            tokens,
            roots,
        }))
    }
}

#[derive(Debug, Clone, Copy)]
struct PageMatch {
    row_id: i64,
    page_no: i64,
    score: f64,
}

struct RankedBook {
    id: i64,
    generation: i64,
    hit_count: i64,
    top: Vec<PageMatch>,
}

impl RankedBook {
    fn consider(&mut self, page: PageMatch, max: usize) {
        self.hit_count += 1;
        // 每本只保留 k<=5 条轻量候选。分数相同按页号取舍，与 SQLite 返回顺序无关。
        let at = self.top.partition_point(|old| {
            old.score
                .total_cmp(&page.score)
                .then(old.page_no.cmp(&page.page_no))
                .is_le()
        });
        if at >= max {
            return;
        }
        if self.top.len() == max {
            self.top.pop();
        }
        self.top.insert(at, page);
    }
}

fn rank(conn: &Connection, query: &Query, k: usize) -> Result<Vec<RankedBook>, ApiError> {
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT t.document_id,t.generation,t.id,t.page_no,bm25(page_fts) {MATCHED}"
        ))
        .map_err(|e| db_err("准备检索失败", e))?;
    let matches = stmt
        .query_map(params![query.expression, query.roots], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, i64>(1)?,
                PageMatch {
                    row_id: row.get(2)?,
                    page_no: row.get(3)?,
                    score: row.get(4)?,
                },
            ))
        })
        .map_err(|e| db_err("执行检索失败", e))?;
    let mut by_book = HashMap::new();
    for item in matches {
        let (id, generation, page) = item.map_err(|e| db_err("读取候选页失败", e))?;
        let book = by_book.entry(id).or_insert_with(|| RankedBook {
            id,
            generation,
            hit_count: 0,
            top: Vec::with_capacity(k),
        });
        book.consider(page, k);
    }
    let mut books = by_book.into_values().collect::<Vec<_>>();
    books.sort_unstable_by(|a, b| {
        a.top[0]
            .score
            .total_cmp(&b.top[0].score)
            .then(a.id.cmp(&b.id))
    });
    Ok(books)
}

// FTS5 的 BM25 统计包括尚未发布的行，故仅比较发布版本号不足以检出顺序变化。
// 令牌覆盖实际文献顺序、每本的代次、命中数及前 k 个 rowid。不会把正文带到 IPC。
fn snapshot_token(books: &[RankedBook]) -> String {
    let mut hash = DefaultHasher::new();
    for book in books {
        (book.id, book.generation, book.hit_count).hash(&mut hash);
        for page in &book.top {
            page.row_id.hash(&mut hash);
        }
    }
    format!("{:016x}", hash.finish())
}

#[derive(Default)]
struct SearchStats {
    candidates: i64,
    raw_rows: usize,
    raw_bytes: usize,
    rank_us: u64,
    read: Duration,
    dto: Duration,
}

pub fn search_global(
    db: &Db,
    params: &GlobalSearchParams,
) -> Result<GlobalSearchPageDto, ApiError> {
    let mut stats = SearchStats::default();
    let page = search(db, params, &mut stats)?;
    tracing::debug!(
        candidates = stats.candidates,
        raw_rows = stats.raw_rows,
        raw_bytes = stats.raw_bytes,
        rank_us = stats.rank_us,
        read_us = stats.read.as_micros() as u64,
        dto_us = stats.dto.as_micros() as u64,
        documents = page.total_documents,
        elapsed_ms = page.took_ms,
        "全库检索"
    );
    Ok(page)
}

fn search(
    db: &Db,
    params: &GlobalSearchParams,
    stats: &mut SearchStats,
) -> Result<GlobalSearchPageDto, ApiError> {
    search_in_snapshot(db, params, stats, || {})
}

fn search_in_snapshot(
    db: &Db,
    params: &GlobalSearchParams,
    stats: &mut SearchStats,
    after_rank: impl FnOnce(),
) -> Result<GlobalSearchPageDto, ApiError> {
    let started = Instant::now();
    let limit = params.document_limit.clamp(1, 50);
    let offset = params.document_offset.max(0);
    let k = params.hits_per_document.clamp(1, 5) as usize;
    let Some(query) = Query::new(params)? else {
        return Ok(GlobalSearchPageDto {
            items: Vec::new(),
            total_documents: 0,
            offset,
            limit,
            snapshot: snapshot_token(&[]),
            took_ms: started.elapsed().as_millis() as i64,
        });
    };
    catalog::snapshot(db, |conn| {
        let begin = Instant::now();
        let books = rank(conn, &query, k)?;
        after_rank();
        let snapshot = snapshot_token(&books);
        stats.candidates = books.iter().map(|b| b.hit_count).sum();
        stats.rank_us = begin.elapsed().as_micros() as u64;
        let mut raw = conn
            .prepare_cached("SELECT raw_text FROM page_text WHERE id=?1")
            .map_err(|e| db_err("准备读取原文失败", e))?;
        let mut items = Vec::with_capacity(limit as usize);
        for book in books.iter().skip(offset as usize).take(limit as usize) {
            let mut hits = Vec::with_capacity(book.top.len());
            let begin = Instant::now();
            let document = catalog::document_by_id(conn, book.id)?;
            stats.read += begin.elapsed();
            for page in &book.top {
                let begin = Instant::now();
                let text: String = raw
                    .query_row([page.row_id], |row| row.get(0))
                    .map_err(|e| db_err("读取命中页原文失败", e))?;
                stats.raw_rows += 1;
                stats.raw_bytes += text.len();
                stats.read += begin.elapsed();
                let begin = Instant::now();
                let ranges = hit_ranges(&text, &query.tokens);
                let snippet = snippet_for(&text, &ranges);
                hits.push(GlobalSearchHitDto {
                    page_no: page.page_no,
                    snippet,
                    ranges,
                });
                stats.dto += begin.elapsed();
            }
            hits.sort_by_key(|h| h.page_no);
            items.push(GlobalSearchResultDto {
                document,
                hit_count: book.hit_count,
                hits,
            });
        }
        Ok(GlobalSearchPageDto {
            items,
            total_documents: books.len() as i64,
            snapshot,
            offset,
            limit,
            took_ms: started.elapsed().as_millis() as i64,
        })
    })
}

pub fn search_count(db: &Db, params: &GlobalSearchParams) -> Result<SearchCountDto, ApiError> {
    let Some(query) = Query::new(params)? else {
        return Ok(SearchCountDto {
            documents: 0,
            pages: 0,
        });
    };
    db.with_read(|conn| {
        conn.prepare_cached(&format!(
            "SELECT COUNT(DISTINCT t.document_id),COUNT(*) {MATCHED}"
        ))
        .and_then(|mut stmt| {
            stmt.query_row(params![query.expression, query.roots], |row| {
                Ok(SearchCountDto {
                    documents: row.get(0)?,
                    pages: row.get(1)?,
                })
            })
        })
        .map_err(|e| db_err("统计检索命中失败", e))
    })
}
