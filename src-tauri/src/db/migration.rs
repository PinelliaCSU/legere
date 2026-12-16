//! The caller holds BEGIN IMMEDIATE. No watcher or worker is running in this
//! process yet. The backup uses another reader so it also sees committed WAL data.
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{
    backup::{Backup, StepResult},
    Connection, OpenFlags,
};
use sha2::{Digest, Sha256};

use super::{db_err, io_err};
use crate::error::{ApiError, ApiErrorCode};

fn invalid(reason: &str) -> ApiError {
    ApiError::new(ApiErrorCode::Db, "数据库升级未完成，已保留旧版本", false)
        .with_detail(reason.to_string())
}

pub(super) fn version(c: &Connection) -> Result<i64, ApiError> {
    c.query_row(
        "SELECT COALESCE(MAX(version),0) FROM schema_migrations",
        [],
        |r| r.get(0),
    )
    .map_err(|e| db_err("读取迁移版本失败", e))
}

#[cfg(windows)]
fn check_space(dir: &Path, db_bytes: u64) -> Result<(), ApiError> {
    use windows::{core::HSTRING, Win32::Storage::FileSystem::GetDiskFreeSpaceExW};
    let path = HSTRING::from(dir.as_os_str());
    let mut available = 0;
    // SAFETY: path is NUL terminated. The only output pointer is valid for the entire call.
    unsafe { GetDiskFreeSpaceExW(&path, Some(&mut available), None, None) }
        .map_err(|e| invalid(&format!("无法确认备份所在卷的可用空间：{e}")))?;
    // Reserve a full backup plus roughly another DB for copied pages and the WAL.
    // SQLite's transaction rollback remains mandatory if the volume fills while writing.
    let needed = db_bytes.saturating_mul(2).saturating_add(16 << 20);
    if available < needed {
        return Err(invalid(&format!(
            "升级空间不足，需要约 {needed} 字节，可用 {available} 字节"
        )));
    }
    Ok(())
}

#[cfg(not(windows))]
fn check_space(_dir: &Path, _db_bytes: u64) -> Result<(), ApiError> {
    // Secondary targets still have SQL_FULL rollback and never open an unverified backup.
    Ok(())
}

pub(super) fn integrity(c: &Connection) -> Result<(), ApiError> {
    let message: String = c
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| db_err("检查 SQLite 文件失败", e))?;
    if message != "ok" {
        return Err(invalid(&format!("SQLite 完整性校验失败：{message}")));
    }
    Ok(())
}

pub(super) fn digest(path: &Path) -> Result<String, ApiError> {
    let mut file = std::fs::File::open(path).map_err(|e| io_err("读取备份文件失败", e))?;
    let mut hash = Sha256::new();
    std::io::copy(&mut file, &mut hash).map_err(|e| io_err("计算备份摘要失败", e))?;
    Ok(format!("{:x}", hash.finalize()))
}

// Stream every user field in primary-key order. Type tags and byte lengths
// distinguish NULL, empty strings, BLOBs and adjacent variable-length fields.
// Only the derived text_state is allowed to change in migration 002.
pub(super) fn reading_data(c: &Connection) -> Result<[u8; 32], ApiError> {
    use rusqlite::types::ValueRef;
    let mut hash = Sha256::new();
    let fail = |e| db_err("核对升级前后的阅读记录失败", e);
    for query in [
        "SELECT * FROM library_roots ORDER BY id",
        "SELECT id,library_root_id,rel_path,rel_path_key,abs_path,abs_path_key,
                file_name,size_bytes,mtime_ms,page_count,pdf_title,pdf_author,pdf_subject,
                pdf_keywords,pdf_producer,pdf_creator,pdf_creation_date,meta_state,index_error_code,
                index_error_msg,last_opened_at,deleted_at,created_at,updated_at FROM documents ORDER BY id",
        "SELECT * FROM reading_progress ORDER BY document_id",
        "SELECT * FROM bookmarks ORDER BY id",
        "SELECT * FROM app_settings ORDER BY key",
    ] {
        hash.update([0xfe]);
        let mut stmt=c.prepare(query).map_err(fail)?;
        let width=stmt.column_count();
        let mut rows=stmt.query([]).map_err(fail)?;
        while let Some(row)=rows.next().map_err(fail)? {
            hash.update([0xff]);
            for i in 0..width {
                match row.get_ref(i).map_err(fail)? {
                    ValueRef::Null=>hash.update([0]),
                    ValueRef::Integer(value)=>{hash.update([1]);hash.update(value.to_be_bytes());}
                    ValueRef::Real(value)=>{hash.update([2]);hash.update(value.to_be_bytes());}
                    value @ (ValueRef::Text(bytes)|ValueRef::Blob(bytes))=>{
                        hash.update([if matches!(value,ValueRef::Text(_)){3}else{4}]);
                        hash.update((bytes.len() as u64).to_be_bytes());
                        hash.update(bytes);
                    }
                }
            }
        }
    }
    Ok(hash.finalize().into())
}

pub(super) fn backup(tx: &Connection, path: &Path, prior: i64) -> Result<String, ApiError> {
    let path = path.canonicalize().map_err(|e| io_err("无法定位旧库", e))?;
    let dir = path.parent().ok_or_else(|| invalid("找不到旧库所在目录"))?;
    let bytes: i64 = tx
        .query_row(
            "SELECT page_count*page_size FROM pragma_page_count,pragma_page_size",
            [],
            |r| r.get(0),
        )
        .map_err(|e| db_err("读取数据库大小失败", e))?;
    check_space(dir, bytes as u64)?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let name = format!("legere-{stamp}-{}.v{prior}.bak", std::process::id());
    let pending = dir.join(format!("{name}.pending"));
    let saved = dir.join(name);
    std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&pending)
        .map_err(|e| io_err("无法创建迁移备份", e))?;
    let result = (|| {
        let source = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| db_err("打开备份读连接失败", e))?;
        {
            let mut out = Connection::open(&pending).map_err(|e| db_err("打开备份目标失败", e))?;
            let step = Backup::new(&source, &mut out)
                .and_then(|b| b.step(-1))
                .map_err(|e| db_err("SQLite 在线备份失败", e))?;
            if step != StepResult::Done {
                return Err(invalid("旧库仍在使用，无法完成备份"));
            }
            out.pragma_update(None, "journal_mode", "DELETE")
                .map_err(|e| db_err("完成备份文件失败", e))?;
        }
        {
            let check = Connection::open_with_flags(&pending, OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|e| db_err("无法重开迁移备份", e))?;
            if version(&check)? != prior {
                return Err(invalid("旧库备份版本不符"));
            }
            integrity(&check)?;
        }
        if saved.exists() {
            return Err(invalid("备份已存在"));
        }
        let hash = digest(&pending)?;
        super::publish_new(&pending, &saved)?;
        tracing::info!(bytes, prior, "在线备份已验证");
        Ok(hash)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&pending);
    }
    result
}

pub(super) fn verify(c: &Connection) -> Result<(), ApiError> {
    integrity(c)?;
    let mismatch: bool = c.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_check)
          OR NOT EXISTS(SELECT 1 FROM record_sequences WHERE kind='root'
                        AND last_id>=COALESCE((SELECT MAX(id) FROM library_roots),0))
          OR NOT EXISTS(SELECT 1 FROM record_sequences WHERE kind='bookmark'
                        AND last_id>=COALESCE((SELECT MAX(id) FROM bookmarks),0))
          OR NOT EXISTS(SELECT 1 FROM document_sequence
                        WHERE last_id>=COALESCE((SELECT MAX(id) FROM documents),0))
          OR EXISTS(SELECT 1 FROM page_text p LEFT JOIN page_fts f ON f.rowid=p.id WHERE f.rowid IS NULL)
          OR EXISTS(SELECT 1 FROM page_fts f LEFT JOIN page_text p ON p.id=f.rowid WHERE p.id IS NULL)
          OR EXISTS(SELECT 1 FROM documents d LEFT JOIN index_generations g
                    ON g.document_id=d.id AND g.generation=d.active_gen AND g.source_rev=d.source_rev
                    AND g.state='published' WHERE d.active_gen IS NOT NULL AND g.generation IS NULL)",
        [], |r| r.get(0)
    ).map_err(|e| db_err("校验升级结果失败", e))?;
    if mismatch {
        return Err(invalid("升级后的外键、索引或代次不匹配"));
    }
    c.execute(
        "INSERT INTO page_fts(page_fts) VALUES('integrity-check')",
        [],
    )
    .map_err(|e| db_err("FTS5 完整性检查失败", e))?;
    Ok(())
}
