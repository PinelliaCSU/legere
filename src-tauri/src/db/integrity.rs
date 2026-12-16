//! Read one WAL snapshot. Count *both* sides of an unpaired rowid, even
//! when the totals happen to be equal. Hidden candidates are expected rows.
use rusqlite::Connection;

use super::{db_err, Db};
use crate::{contracts::dto::IntegrityReportDto, error::ApiError};

pub fn check(db: &Db) -> Result<IntegrityReportDto, ApiError> {
    db.with_read(|conn|{
        let snapshot=conn.unchecked_transaction().map_err(|e|db_err("建立一致性快照失败",e))?;
        let page_text_rows=scalar(&snapshot,"SELECT COUNT(*) FROM page_text")?;
        let fts_rows=scalar(&snapshot,"SELECT COUNT(*) FROM page_fts")?;
        let orphan_pages=scalar(&snapshot,
            "SELECT (SELECT COUNT(*) FROM page_text p
                       LEFT JOIN documents d ON d.id=p.document_id
                       LEFT JOIN index_generations g ON g.document_id=p.document_id AND g.generation=p.generation
                       LEFT JOIN page_fts f ON f.rowid=p.id
                       WHERE d.id IS NULL OR g.generation IS NULL OR f.rowid IS NULL)
                  + (SELECT COUNT(*) FROM page_fts f LEFT JOIN page_text p ON p.id=f.rowid WHERE p.id IS NULL)"
        )?;
        let mut stmt=snapshot.prepare(
            "SELECT d.id FROM documents d LEFT JOIN index_generations g
              ON g.document_id=d.id AND g.generation=d.active_gen
             AND g.source_rev=d.source_rev AND g.state='published'
             WHERE (d.deleted_at IS NULL AND d.text_state IN ('indexed','no_text') AND (
                g.generation IS NULL OR g.total_pages IS NULL OR g.processed_pages<>g.total_pages
                OR (d.text_state='indexed')<>(g.indexed_pages>0)
                OR g.indexed_pages<>(SELECT COUNT(*) FROM page_text p JOIN page_fts f ON f.rowid=p.id
                                  WHERE p.document_id=d.id AND p.generation=d.active_gen)
             )) OR (d.active_gen IS NOT NULL AND
                (d.deleted_at IS NOT NULL OR d.text_state NOT IN ('indexed','no_text')))
             ORDER BY d.id"
        ).map_err(|e|db_err("准备一致性查询失败",e))?;
        let mislabeled_documents=stmt.query_map([],|r|r.get::<_,i64>(0))
            .map_err(|e|db_err("执行一致性查询失败",e))?
            .collect::<Result<Vec<_>,_>>().map_err(|e|db_err("读取一致性结果失败",e))?;
        Ok(IntegrityReportDto{fts_rows,page_text_rows,orphan_pages,mislabeled_documents})
    })
}

fn scalar(conn: &Connection, sql: &str) -> Result<i64, ApiError> {
    conn.query_row(sql, [], |r| r.get(0))
        .map_err(|e| db_err("一致性计数失败", e))
}
