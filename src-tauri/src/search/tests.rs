// M11 单测：查询净化、MATCH 构造、命中区间与上下文。

use crate::contracts::dto::{GlobalSearchParams, SearchMode};
use crate::db::{
    repo::{
        insert_index_page, insert_page_with_fts, DocumentRepo, LibraryRootRepo, NewDocument,
        SqlRepos,
    },
    Db,
};

use super::{
    build_match, hit_ranges, sanitize_query, search, search_count, search_global, snippet_for,
    SearchStats,
};

#[test]
fn sanitize_strips_fts_syntax() {
    assert_eq!(sanitize_query("中文 \"分词\" * AND"), "中文 分词  AND");
    assert_eq!(sanitize_query("   "), "");
    assert_eq!(sanitize_query("a-b(c)"), "abc");
}

#[test]
fn match_expression_shapes() {
    let tokens = vec!["中文".to_string(), "分词".to_string()];
    assert_eq!(
        build_match(&tokens, SearchMode::Phrase).unwrap(),
        "\"中文 分词\""
    );
    assert_eq!(
        build_match(&tokens, SearchMode::Terms).unwrap(),
        "中文 AND 分词"
    );
    assert!(build_match(&[], SearchMode::Phrase).is_none());
}

#[test]
fn ranges_use_char_offsets() {
    let raw = "中文分词的效果";
    let ranges = hit_ranges(raw, &["分词".to_string()]);
    assert_eq!(ranges.len(), 1);
    let (start, end) = ranges[0];
    // 字符索引 2..4 -> 分词
    let chars: Vec<char> = raw.chars().collect();
    let hit: String = chars[start as usize..end as usize].iter().collect();
    assert_eq!(hit, "分词");
}

#[test]
fn snippet_has_ellipsis_when_truncated() {
    let raw = "前面很多字".repeat(10) + "目标词" + &"后面很多字".repeat(10);
    let ranges = hit_ranges(&raw, &["目标词".to_string()]);
    let snip = snippet_for(&raw, &ranges);
    assert!(snip.contains("目标词"));
    assert!(snip.starts_with('…') && snip.ends_with('…'));
    assert!(snip.chars().count() < 60);
}

#[test]
fn expanding_lowercase_and_multibyte_offsets_still_refer_to_the_original_page() {
    let raw = "İ🦊Needle 目标 needle";
    assert_eq!(
        hit_ranges(
            raw,
            &["i".into(), "needle".into(), "目标".into(), "needle".into()]
        ),
        vec![(0, 1), (2, 8), (9, 11), (12, 18)],
    );
    assert_eq!(hit_ranges("ΟΣ İ ΟΣ", &["ος".into()]), vec![(0, 2), (5, 7)]);
}

fn fixture(run: impl FnOnce(&Db)) {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir =
        std::env::temp_dir().join(format!("legere-search-unit-{}-{stamp}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let db = Db::open(&dir.join("isolated.db")).unwrap();
    run(&db);
    drop(db);
    std::fs::remove_dir_all(dir).unwrap();
}

fn insert(conn: &rusqlite::Connection, root: i64, name: &str) -> i64 {
    SqlRepos
        .insert_found(
            conn,
            NewDocument {
                library_root_id: root,
                rel_path: name,
                abs_path: &format!("/fixture/{root}/{name}"),
                file_name: name,
                size_bytes: 1,
                mtime_ms: 1,
            },
        )
        .unwrap()
}

fn query() -> GlobalSearchParams {
    GlobalSearchParams {
        query: "needle".into(),
        mode: SearchMode::Phrase,
        root_ids: None,
        hits_per_document: 2,
        document_offset: 0,
        document_limit: 2,
    }
}

#[test]
fn rank_filters_counts_offsets_and_delayed_raw_text_reads() {
    fixture(|db| {
        let (a, b, low, high, tie) = db
            .transaction(|conn| {
                let a = SqlRepos.add(conn, "/fixture/a", "A")?.id;
                let b = SqlRepos.add(conn, "/fixture/b", "B")?.id;
                let low = insert(conn, a, "same.pdf");
                let high = insert(conn, b, "same.pdf");
                let tie = insert(conn, b, "tie.pdf");
                let gone = insert(conn, a, "gone.pdf");
                for id in [low, high, tie, gone] {
                    for (page, count) in [(7, 4), (4, 3), (3, 3), (1, 1), (2, 1)] {
                        let count = if id == low { 1 } else { count };
                        let tokens = "needle ".repeat(count) + &"foo ".repeat(5 - count);
                        insert_page_with_fts(conn, id, page, "needle", &tokens)?;
                    }
                }
                SqlRepos.soft_delete(conn, gone)?;
                Ok((a, b, low, high, tie))
            })
            .unwrap();
        let mut params = query();
        let mut stats = SearchStats::default();
        let page = search(db, &params, &mut stats).unwrap();
        let count = search_count(db, &params).unwrap();
        assert_eq!(
            (page.total_documents, count.documents, count.pages),
            (3, 3, 15)
        );
        assert_eq!(
            page.items.iter().map(|i| i.document.id).collect::<Vec<_>>(),
            vec![high, tie]
        );
        assert_eq!(
            (stats.candidates, stats.raw_rows, stats.raw_bytes),
            (15, 4, 24)
        );
        for item in page.items {
            assert_eq!(item.hit_count, 5);
            // First choose pages 7 and 3 by score and page number, then display in page order.
            assert_eq!(
                item.hits.iter().map(|p| p.page_no).collect::<Vec<_>>(),
                vec![3, 7]
            );
        }
        params.document_offset = 2;
        let last = search_global(db, &params).unwrap();
        assert_eq!(last.items[0].document.id, low);
        assert_eq!(last.snapshot, page.snapshot);
        params.document_offset = 9;
        let mut out = SearchStats::default();
        let empty = search(db, &params, &mut out).unwrap();
        assert!(empty.items.is_empty());
        assert_eq!((out.raw_rows, empty.total_documents), (0, 3));
        params.document_offset = 0;
        for (roots, total) in [(vec![a], 1), (vec![b], 2), (vec![a, b], 3), (vec![987], 0)] {
            params.root_ids = Some(roots);
            let count = search_count(db, &params).unwrap();
            assert_eq!((count.documents, count.pages), (total, total * 5));
            assert_eq!(search_global(db, &params).unwrap().total_documents, total);
        }
        params.root_ids = None;
        db.transaction(|conn| {
            conn.execute("UPDATE library_roots SET enabled=0 WHERE id=?1", [b])
                .unwrap();
            Ok(())
        })
        .unwrap();
        assert_eq!(search_count(db, &params).unwrap().documents, 1);
        assert_eq!(
            search_global(db, &params).unwrap().items[0].document.id,
            low
        );
        for text in ["noresults", "\"**()"] {
            params.query = text.into();
            let count = search_count(db, &params).unwrap();
            assert_eq!((count.documents, count.pages), (0, 0));
            assert_eq!(search_global(db, &params).unwrap().total_documents, 0);
        }
    })
}

#[test]
fn snapshot_detects_bm25_changes_even_before_candidate_is_published() {
    fixture(|db| {
        let (short, long) = db
            .transaction(|conn| {
                let root = SqlRepos.add(conn, "/fixture", "A")?.id;
                let short = insert(conn, root, "short.pdf");
                let long = insert(conn, root, "long.pdf");
                insert_page_with_fts(conn, short, 1, "needle before", "needle")?;
                insert_page_with_fts(conn, long, 1, "needle", "needle needle a b c d")?;
                Ok((short, long))
            })
            .unwrap();
        let params = query();
        let before = search_global(db, &params).unwrap();
        assert_eq!(before.items[0].document.id, short);
        let generation = db.transaction(|conn| {
            conn.execute("INSERT INTO index_generations(document_id,source_rev,state,processed_pages,indexed_pages,total_pages)
                          VALUES(?1,1,'building',1,1,1)",[short]).unwrap();
            let generation = conn.last_insert_rowid();
            insert_index_page(conn, short, generation, 1, "needle after", 12, &("needle ".to_owned()+&"other ".repeat(120)))?;
            Ok(generation)
        }).unwrap();
        // FTS5 counts uncommitted-to-publication rows in the corpus. The ranking really flips.
        let during = search_global(db, &params).unwrap();
        assert_eq!(during.items[0].document.id, long);
        assert_eq!(during.items[1].hits[0].snippet, "needle before");
        assert_eq!(search_count(db, &params).unwrap().pages, 2);
        assert_ne!(before.snapshot, during.snapshot);
        db.transaction(|conn| {
            conn.execute("UPDATE index_generations SET state='retired' WHERE document_id=?1 AND state='published'", [short]).unwrap();
            conn.execute("UPDATE index_generations SET state='published' WHERE generation=?1", [generation]).unwrap();
            conn.execute("UPDATE documents SET active_gen=?1 WHERE id=?2", [generation,short]).unwrap();
            Ok(())
        }).unwrap();
        let after = search_global(db, &params).unwrap();
        assert_eq!(after.items[0].document.id, long);
        assert_eq!(after.items[1].hits[0].snippet, "needle after");
        assert_eq!(search_count(db, &params).unwrap().pages, 2);
        assert_ne!(after.snapshot, during.snapshot);
        db.transaction(|conn| SqlRepos.update_facts(conn, short, 99, 10))
            .unwrap();
        assert_eq!(search_count(db, &params).unwrap().documents, 1);
        assert_eq!(search_global(db, &params).unwrap().total_documents, 1);
    })
}

#[test]
fn publication_and_gc_between_rank_and_read_keep_one_page_consistent() {
    use crate::contracts::dto::DirectoryQuery;
    use crate::db::catalog::directory;
    use std::collections::HashSet;
    fixture(|db| {
        let (root, last) = db
            .transaction(|c| {
                let root = SqlRepos.add(c, "/papers", "Original root")?.id;
                let mut last = 0;
                for n in 1..=24 {
                    last = insert(c, root, &format!("book-{n}.pdf"));
                    insert_page_with_fts(
                        c,
                        last,
                        1,
                        "needle original",
                        "needle more more more more",
                    )?;
                }
                c.execute(
                    "UPDATE documents SET pdf_title='Old title',pdf_author='Author' WHERE id=?1",
                    [last],
                )
                .unwrap();
                Ok((root, last))
            })
            .unwrap();
        let mut params = query();
        params.document_limit = 20;
        let first = search_global(db, &params).unwrap();
        let mut old_ids = first
            .items
            .iter()
            .map(|i| i.document.id)
            .collect::<HashSet<_>>();
        assert_eq!(old_ids.len(), 20);
        assert!(!old_ids.contains(&last));
        params.document_offset = 20;
        let second=super::search_in_snapshot(db,&params,&mut SearchStats::default(),|| {
            // The reader has finished ranking. Commit publication and reclaim
            // the previous generation on a different connection before it reads any DTO.
            std::thread::scope(|scope| scope.spawn(|| db.transaction(|c| {
                let old:i64=c.query_row("SELECT active_gen FROM documents WHERE id=?1",[last],|r|r.get(0)).unwrap();
                c.execute(
                    "INSERT INTO index_generations(document_id,source_rev,state,total_pages,processed_pages,indexed_pages)
                     VALUES(?1,1,'published',1,1,1)",[last]
                ).unwrap();
                let generation=c.last_insert_rowid();
                insert_index_page(c,last,generation,1,"needle replacement",18,"needle needle needle needle needle")?;
                c.execute("UPDATE documents SET active_gen=?1,pdf_title='New title' WHERE id=?2",[generation,last]).unwrap();
                c.execute("DELETE FROM index_generations WHERE generation=?1",[old]).unwrap();
                SqlRepos.rename(c,root,"Renamed root")?;
                Ok(())
            })).join().unwrap().unwrap());
        }).unwrap();
        assert_eq!(first.snapshot, second.snapshot);
        let previous = second.items.last().unwrap();
        assert_eq!(previous.document.id, last);
        assert_eq!(previous.document.pdf_title.as_deref(), Some("Old title"));
        assert_eq!(previous.hits[0].snippet, "needle original");
        for item in &second.items {
            assert!(old_ids.insert(item.document.id));
        }
        assert_eq!(old_ids.len(), 24);

        // A subsequent page belongs to a different ordered result. Refresh
        // the first page as the UI does and only combine identical tokens.
        let new_second = search_global(db, &params).unwrap();
        assert_ne!(new_second.snapshot, first.snapshot);
        params.document_offset = 0;
        let refreshed = search_global(db, &params).unwrap();
        assert_eq!(refreshed.snapshot, new_second.snapshot);
        let current = &refreshed.items[0];
        assert_eq!(current.document.id, last);
        assert_eq!(current.document.pdf_title.as_deref(), Some("New title"));
        assert_eq!(current.document.pdf_author.as_deref(), Some("Author"));
        assert_eq!(current.hits[0].snippet, "needle replacement");
        let mut ids = HashSet::new();
        for item in refreshed.items.iter().chain(new_second.items.iter()) {
            assert!(ids.insert(item.document.id));
        }
        assert_eq!(ids, old_ids);
        let roots = directory(
            db,
            &DirectoryQuery {
                root_id: None,
                path: String::new(),
                offset: 0,
                limit: 50,
            },
        )
        .unwrap();
        assert_eq!(roots.items[0].name, "Renamed root");
        assert_eq!(roots.items[0].doc_count, 24);
    });
}
