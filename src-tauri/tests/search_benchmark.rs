//! 真实磁盘数据库与生产查询。这个测试也可原样放进 61a5c14 的 tests/。
//! 用 001 建库后通过 Db::open 执行当前版本的升级流程，定时不含造数和迁移。
use std::collections::HashSet;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use legere_lib::contracts::dto::{GlobalSearchParams, SearchMode};
use legere_lib::db::Db;
use legere_lib::search::{search_count, search_global};
use rusqlite::{params, Connection};
use serde_json::json;

const BOOKS: i64 = 200;
const PAGES: i64 = 500;

fn create_library(path: &std::path::Path) {
    let mut conn = Connection::open(path).unwrap();
    let tx = conn.transaction().unwrap();
    tx.execute_batch(include_str!("../migrations/001_init.sql"))
        .unwrap();
    tx.execute_batch(
        "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
         INSERT INTO schema_migrations VALUES (1,'001_init','2026');
         INSERT INTO library_roots(id,path,display_name,created_at) VALUES(1,'synthetic','synthetic','2026');",
    ).unwrap();
    // 严格沿用对照组。FTS 使用独立的短 token 串模拟频率，原文每行 1746 字节。
    let raw = "汉字测试描述".to_owned() + &"自由与必然的关系。".repeat(64);
    assert_eq!(raw.len(), 1_746);
    let chars = raw.chars().count() as i64;
    {
        let mut page = tx
            .prepare("INSERT INTO page_text VALUES(?1,?2,?3,?4,?5)")
            .unwrap();
        let mut fts = tx
            .prepare("INSERT INTO page_fts(rowid,seg_text) VALUES(?1,?2)")
            .unwrap();
        for doc in 1..=BOOKS {
            let name = format!("d{doc}");
            tx.execute(
                "INSERT INTO documents (id,library_root_id,rel_path,rel_path_key,abs_path,abs_path_key,
                  file_name,size_bytes,mtime_ms,page_count,text_state,created_at,updated_at)
                 VALUES (?1,1,?2,?2,?2,?2,?2,1,1,?3,'indexed','2026','2026')",
                params![doc, name, PAGES],
            ).unwrap();
            let plain = "与 必然 的 关系";
            let hit = "自由 ".repeat((doc % 3 + 1) as usize) + plain;
            for p in 1..=PAGES {
                let row = (doc - 1) * PAGES + p;
                page.execute(params![row, doc, p, &raw, chars]).unwrap();
                fts.execute(params![row, if p % 5 == 0 { &hit } else { plain }])
                    .unwrap();
            }
        }
    }
    tx.commit().unwrap();
}

#[test]
#[ignore = "100k pages on disk; cargo test --test search_benchmark --release -- --ignored --nocapture"]
fn full_corpus_search() {
    if std::env::var_os("LEGERE_SEARCH_PROFILE").is_some() {
        tracing_subscriber::fmt()
            .with_env_filter("legere_lib::search=debug")
            .with_ansi(false)
            .without_time()
            .try_init()
            .unwrap();
    }
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("legere-search-{}-{nonce}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let path = root.join("synthetic.db");
    create_library(&path);
    let db = Db::open(&path).unwrap();
    let mut reports = vec![];
    let mut complete = true;
    for (case, query, expected) in [("common", "自由", 100_i64), ("dense", "关系", 500)] {
        let mut params = GlobalSearchParams {
            query: query.to_owned(),
            mode: SearchMode::Phrase,
            root_ids: None,
            hits_per_document: 3,
            document_offset: 0,
            document_limit: 20,
        };
        // 两条路径均预热一次，剔除分词器初始化。另报首次成本。
        let first = Instant::now();
        let warm = search_global(&db, &params).unwrap();
        let first_us = first.elapsed().as_micros() as u64;
        let count = search_count(&db, &params).unwrap();
        assert_eq!((count.documents, count.pages), (BOOKS, BOOKS * expected));
        let mut page_us = vec![];
        let mut count_us = vec![];
        let mut serde_us = vec![];
        for _ in 0..10 {
            let start = Instant::now();
            let page = search_global(&db, &params).unwrap();
            page_us.push(start.elapsed().as_micros() as u64);
            let start = Instant::now();
            std::hint::black_box(serde_json::to_vec(&page).unwrap());
            serde_us.push(start.elapsed().as_micros() as u64);
            let start = Instant::now();
            let count = search_count(&db, &params).unwrap();
            count_us.push(start.elapsed().as_micros() as u64);
            assert_eq!(count.pages, BOOKS * expected);
            assert_eq!(page.total_documents, warm.total_documents);
        }
        let mut ids = HashSet::new();
        let mut ordered = vec![];
        let mut pages_exact = true;
        let best_pages = if case == "common" {
            [5, 10, 15]
        } else {
            [1, 2, 3]
        };
        for offset in (0..BOOKS).step_by(20) {
            params.document_offset = offset;
            let page = search_global(&db, &params).unwrap();
            assert_eq!(page.total_documents, warm.total_documents);
            for item in page.items {
                assert!(ids.insert(item.document.id), "跨页重复");
                ordered.push(item.document.id);
                pages_exact &= item.hit_count == expected
                    && item.hits.len() == 3
                    && item.hits.iter().map(|p| p.page_no).eq(best_pages);
            }
        }
        params.document_offset = BOOKS;
        let empty = search_global(&db, &params).unwrap();
        assert!(empty.items.is_empty());
        assert_eq!(empty.total_documents, warm.total_documents);
        let first_hits: usize = warm.items.iter().map(|d| d.hits.len()).sum();
        let mut expected_order = (1..=BOOKS).collect::<Vec<_>>();
        if case == "common" {
            expected_order.sort_by_key(|doc| -(doc % 3));
        }
        let order_exact = ordered == expected_order;
        reports.push(json!({
            "case": case, "sqlite": rusqlite::version(), "version": env!("CARGO_PKG_VERSION"),
            "count_documents": count.documents, "count_pages": count.pages,
            "result_documents": warm.total_documents, "reachable_documents": ids.len(),
            "first_page_hits": first_hits, "per_book_counts_and_order_exact": pages_exact,
            "document_order_exact": order_exact,
            "first_ids": &ordered[..ordered.len().min(5)],
            "first_us": first_us, "page_us": page_us, "count_us": count_us, "serde_us": serde_us,
        }));
        complete &= warm.total_documents == BOOKS
            && ids.len() == BOOKS as usize
            && pages_exact
            && first_hits == 60
            && order_exact;
    }
    drop(db);
    std::fs::remove_dir_all(&root).unwrap();
    println!(
        "LEGERE_SEARCH_BENCH {}",
        serde_json::to_string(&reports).unwrap()
    );
    assert!(complete, "文档分页丢失结果，或计数不准确");
}
