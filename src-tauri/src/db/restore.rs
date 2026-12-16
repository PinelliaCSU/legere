//! Offline v1.2 rollback. Both sources are opened read-only. The destination
//! must not exist, even if it is empty. Never resolve a default application path.
use std::{
    fs::{File, OpenOptions},
    io::{BufWriter, Write},
    path::Path,
};

use rusqlite::{
    backup::{Backup, StepResult},
    params_from_iter, Connection, OpenFlags, OptionalExtension,
};
use serde::Serialize;

use super::{db_err, io_err, migration};
use crate::error::{ApiError, ApiErrorCode};

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RestoreReport {
    pub matched_documents: i64,
    pub unmerged_documents: i64,
    pub new_documents: i64,
    pub progress_records: i64,
    pub bookmarks: i64,
    pub reassigned_bookmark_ids: i64,
    pub repaired_fts_rows: usize,
    pub removed_fts_rows: usize,
    pub orphaned_text_rows: usize,
}

fn invalid(reason: &str) -> ApiError {
    ApiError::new(ApiErrorCode::InvalidArg, reason, false)
}

fn read_only(path: &Path, versions: &[i64]) -> Result<Connection, ApiError> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| db_err("只读打开源数据库失败", e))?;
    db.execute_batch("BEGIN")
        .map_err(|e| db_err("打开只读快照失败", e))?;
    if !versions.contains(&migration::version(&db)?) {
        return Err(invalid("源数据库版本不正确"));
    }
    migration::integrity(&db)?;
    Ok(db)
}

fn create(path: &Path) -> Result<File, ApiError> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|e| io_err("无法新建回退文件", e))
}

// Only one row of reading data is materialized at a time. Never export PDF
// bodies, index text or FTS tokens. All archive statements use fixed columns.
fn copy_rows(
    source: &Connection,
    dest: &Connection,
    sql: &str,
    insert: &str,
) -> rusqlite::Result<()> {
    let mut stmt = source.prepare(sql)?;
    let width = stmt.column_count();
    let mut rows = stmt.query([])?;
    let mut dest = dest.prepare(insert)?;
    while let Some(row) = rows.next()? {
        let values = (0..width)
            .map(|n| row.get::<_, rusqlite::types::Value>(n))
            .collect::<rusqlite::Result<Vec<_>>>()?;
        dest.execute(params_from_iter(values))?;
    }
    Ok(())
}

fn export(source: &Connection, path: &Path) -> rusqlite::Result<()> {
    let mut rescue = Connection::open(path)?;
    let tx = rescue.transaction()?;
    tx.execute_batch(
        "CREATE TABLE documents(id INTEGER PRIMARY KEY,library_root_id,root_path,abs_path,
            abs_path_key,rel_path_key,size_bytes,mtime_ms,file_identity,source_rev,last_opened_at,deleted_at);
         CREATE TABLE reading_progress(document_id INTEGER PRIMARY KEY,page_no,scroll_ratio,zoom,mode,updated_at);
         CREATE TABLE bookmarks(id INTEGER PRIMARY KEY,document_id,page_no,title,note,color,created_at,updated_at);
         CREATE INDEX by_document ON bookmarks(document_id);
         CREATE TABLE app_settings(key TEXT PRIMARY KEY,value,updated_at);"
    )?;
    copy_rows(source,&tx,
        "SELECT d.id,d.library_root_id,r.path,d.abs_path,d.abs_path_key,d.rel_path_key,d.size_bytes,
            d.mtime_ms,d.file_identity,d.source_rev,d.last_opened_at,d.deleted_at
         FROM documents d JOIN library_roots r ON r.id=d.library_root_id",
        "INSERT INTO documents VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")?;
    copy_rows(
        source,
        &tx,
        "SELECT * FROM reading_progress",
        "INSERT INTO reading_progress VALUES(?,?,?,?,?,?)",
    )?;
    copy_rows(
        source,
        &tx,
        "SELECT * FROM bookmarks",
        "INSERT INTO bookmarks VALUES(?,?,?,?,?,?,?,?)",
    )?;
    copy_rows(
        source,
        &tx,
        "SELECT * FROM app_settings",
        "INSERT INTO app_settings VALUES(?,?,?)",
    )?;
    tx.commit()
}

fn write_list(c: &Connection, path: &Path) -> Result<(), ApiError> {
    let mut output = BufWriter::new(create(path)?);
    let mut stmt = c
        .prepare(
            "SELECT s.id,COALESCE(a.abs_path,d.abs_path),s.reason,p.page_no,
           (SELECT COUNT(*) FROM rescue.bookmarks b WHERE b.document_id=s.id)
         FROM decisions s LEFT JOIN rescue.documents a ON a.id=s.id
         LEFT JOIN main.documents d ON d.id=s.id
         LEFT JOIN rescue.reading_progress p ON p.document_id=s.id
         WHERE s.reason IS NOT NULL ORDER BY s.id",
        )
        .map_err(|e| db_err("读取未合并清单失败", e))?;
    let rows = stmt
        .query_map([], |r| {
            Ok(serde_json::json!({
                "documentId":r.get::<_,i64>(0)?,
                "path":r.get::<_,String>(1)?,
                "reason":r.get::<_,String>(2)?,
                "progressPage":r.get::<_,Option<i64>>(3)?,
                "bookmarks":r.get::<_,i64>(4)?,
            }))
        })
        .map_err(|e| db_err("生成未合并清单失败", e))?;
    let fail = |e| io_err("写入未合并清单失败", e);
    output.write_all(b"[").map_err(fail)?;
    for (n, row) in rows.enumerate() {
        if n > 0 {
            output.write_all(b",").map_err(fail)?;
        }
        let row = row.map_err(|e| db_err("读取未合并文献失败", e))?;
        serde_json::to_writer(&mut output, &row).map_err(|e| ApiError::internal(e.to_string()))?;
    }
    output
        .write_all(b"]\n")
        .and_then(|_| output.flush())
        .map_err(fail)
}

// A v1 backup can be internally valid SQLite but contain dangling contentless
// FTS rowids or text left by a pre-v1.3 interrupted write. Only the private
// rollback copy may be repaired. Materialize IDs before changing the FTS table
// so we never mutate a virtual table while stepping over its live cursor.
fn repair_index(c: &Connection) -> rusqlite::Result<(usize, usize, usize)> {
    let orphaned = c.execute(
        "DELETE FROM main.page_text WHERE NOT EXISTS
         (SELECT 1 FROM main.documents WHERE id=page_text.document_id)",
        [],
    )?;
    c.execute_batch(
        "CREATE TEMP TABLE extra_fts(id INTEGER PRIMARY KEY);
         INSERT INTO extra_fts
           SELECT f.rowid FROM main.page_fts f LEFT JOIN main.page_text p ON p.id=f.rowid
           WHERE p.id IS NULL;
         CREATE TEMP TABLE missing_fts(id INTEGER PRIMARY KEY);
         INSERT INTO missing_fts
           SELECT p.id FROM main.page_text p LEFT JOIN main.page_fts f ON f.rowid=p.id
           WHERE f.rowid IS NULL;",
    )?;
    let removed = c.execute(
        "DELETE FROM main.page_fts WHERE rowid IN (SELECT id FROM extra_fts)",
        [],
    )?;
    let mut select =
        c.prepare("SELECT p.id,p.raw_text FROM missing_fts m JOIN main.page_text p ON p.id=m.id")?;
    let mut rows = select.query([])?;
    let mut insert = c.prepare("INSERT INTO main.page_fts(rowid,seg_text) VALUES(?1,?2)")?;
    let mut repaired = 0;
    while let Some(row) = rows.next()? {
        let text: String = row.get(1)?;
        repaired += insert.execute((row.get::<_, i64>(0)?, crate::index::build_seg_text(&text)))?;
    }
    c.execute(
        "INSERT INTO main.page_fts(page_fts) VALUES('integrity-check')",
        [],
    )?;
    Ok((repaired, removed, orphaned))
}

fn verify(c: &Connection) -> Result<(), ApiError> {
    migration::integrity(c)?;
    let mismatch:bool=c.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)
          OR EXISTS(SELECT 1 FROM main.page_text p LEFT JOIN main.page_fts f ON f.rowid=p.id WHERE f.rowid IS NULL)
          OR EXISTS(SELECT 1 FROM main.page_fts f LEFT JOIN main.page_text p ON p.id=f.rowid WHERE p.id IS NULL)
          OR EXISTS(SELECT document_id,page_no,title,note,color,created_at,updated_at,COUNT(*)
                     FROM imported GROUP BY 1,2,3,4,5,6,7
                    EXCEPT SELECT document_id,page_no,title,note,color,created_at,updated_at,COUNT(*)
                     FROM main.bookmarks WHERE document_id IN (SELECT id FROM matched)
                     GROUP BY 1,2,3,4,5,6,7)
          OR (SELECT COUNT(*) FROM imported)<>(SELECT COUNT(*) FROM main.bookmarks
                                             WHERE document_id IN (SELECT id FROM matched))
          OR EXISTS(SELECT * FROM eligible_progress EXCEPT SELECT * FROM main.reading_progress)
          OR EXISTS(SELECT * FROM eligible_settings EXCEPT SELECT * FROM main.app_settings)
          OR EXISTS(SELECT * FROM eligible_history EXCEPT SELECT id,last_opened_at FROM main.documents)",
        [], |r|r.get(0)
    ).map_err(|e|db_err("核对回退结果失败",e))?;
    if mismatch || migration::version(c)? != 1 {
        return Err(invalid("回退校验未通过，禁止用临时文件替换应用数据"));
    }
    Ok(())
}

/// Make a new v1 library and an independent v1.3 reading-data export. Failures
/// before validation never create a usable legere.db in the new directory.
pub fn prepare_v12(backup: &Path, current: &Path, out: &Path) -> Result<RestoreReport, ApiError> {
    if out
        .try_exists()
        .map_err(|e| io_err("检查输出目录失败", e))?
    {
        return Err(invalid("请指定一个尚不存在的新目录"));
    }
    for ext in ["-wal", "-journal"] {
        let mut sidecar = backup.as_os_str().to_owned();
        sidecar.push(ext);
        if Path::new(&sidecar)
            .try_exists()
            .map_err(|e| io_err("检查旧库备份失败", e))?
        {
            return Err(invalid("备份旁有写入日志，请使用完整独立的原始备份"));
        }
    }
    let old = read_only(backup, &[1])?;
    let live = read_only(current, &[2, 3])?;
    let expected: Option<String> = live
        .query_row(
            "SELECT sha256 FROM migration_origin WHERE prior_version=1",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| db_err("读取备份标识失败", e))?;
    if expected.as_deref() != Some(migration::digest(backup)?.as_str()) {
        return Err(invalid("备份与此数据库不匹配，或数据库没有旧版本"));
    }
    std::fs::create_dir(out).map_err(|e| io_err("新建输出目录失败", e))?;
    let archive = out.join("reading-v13.sqlite");
    create(&archive)?;
    export(&live, &archive).map_err(|e| db_err("导出 v1.3 阅读记录失败", e))?;
    drop(live);
    let pending = out.join("legere-v12.pending");
    create(&pending)?;
    let mut db = Connection::open(&pending).map_err(|e| db_err("创建回退副本失败", e))?;
    let step = Backup::new(&old, &mut db)
        .and_then(|b| b.step(-1))
        .map_err(|e| db_err("还原旧库副本失败", e))?;
    if step != StepResult::Done {
        return Err(invalid("无法完成旧库副本"));
    }
    drop(old);
    db.execute_batch("PRAGMA foreign_keys=ON")
        .map_err(|e| db_err("启用外键失败", e))?;
    db.execute(
        "ATTACH DATABASE ?1 AS rescue",
        [archive.to_str().ok_or_else(|| invalid("输出路径无效"))?],
    )
    .map_err(|e| db_err("读取导出记录失败", e))?;
    let tx = db
        .transaction()
        .map_err(|e| db_err("打开合并事务失败", e))?;
    tx.execute_batch(include_str!("restore.sql"))
        .map_err(|e| db_err("合并阅读记录失败", e))?;
    let (repaired_fts_rows, removed_fts_rows, orphaned_text_rows) =
        repair_index(&tx).map_err(|e| db_err("修复回退副本的索引失败", e))?;
    verify(&tx)?;
    let report = tx
        .query_row(
            "SELECT (SELECT COUNT(*) FROM matched),
                (SELECT COUNT(*) FROM decisions WHERE reason IS NOT NULL),
                (SELECT COUNT(*) FROM decisions WHERE reason='added_since_upgrade'),
                (SELECT COUNT(*) FROM eligible_progress),
                (SELECT COUNT(*) FROM imported),(SELECT COUNT(*) FROM conflicts)",
            [],
            |r| {
                Ok(RestoreReport {
                    matched_documents: r.get(0)?,
                    unmerged_documents: r.get(1)?,
                    new_documents: r.get(2)?,
                    progress_records: r.get(3)?,
                    bookmarks: r.get(4)?,
                    reassigned_bookmark_ids: r.get(5)?,
                    repaired_fts_rows,
                    removed_fts_rows,
                    orphaned_text_rows,
                })
            },
        )
        .map_err(|e| db_err("统计回退结果失败", e))?;
    write_list(&tx, &out.join("unmerged.json"))?;
    tx.commit().map_err(|e| db_err("保存回退结果失败", e))?;
    drop(db);
    let dest = out.join("legere.db");
    if dest
        .try_exists()
        .map_err(|e| io_err("检查目标数据库失败", e))?
    {
        return Err(invalid("目标已存在，拒绝覆盖"));
    }
    super::publish_new(&pending, &dest)?;
    Ok(report)
}
