// M03 · SQLite 连接、PRAGMA、迁移与能力探针（docs/04 §2/§5，决策 D10/V-03）。
//
// 并发模型：一个写连接（Mutex 串行化）+ 多个只读连接。WAL 下读写互不阻塞；
// 写事务必须短（批提交由调用方控制）。

pub mod catalog;
pub mod integrity;
mod migration;
#[cfg(windows)]
mod priority;
#[cfg(windows)]
pub(crate) use priority::enter_index_worker;
pub mod probe;
pub mod repo;
pub mod restore;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{Connection, TransactionBehavior};

use crate::error::{ApiError, ApiErrorCode, DomainError};

/// 迁移脚本按序号嵌入二进制；新增迁移只追加，不改旧文件（docs/04 §5）。
const MIGRATIONS: &[(i64, &str, &str)] = &[
    (1, "001_init", include_str!("../../migrations/001_init.sql")),
    (
        2,
        "002_index_generations",
        include_str!("../../migrations/002_index_generations.sql"),
    ),
    (
        3,
        "003_record_ids",
        include_str!("../../migrations/003_record_ids.sql"),
    ),
];

#[derive(Debug, Clone, Copy, Default)]
pub struct DbCapabilities {
    pub fts5: bool,
    pub contentless_delete: bool,
}

pub struct Db {
    path: PathBuf,
    write: Mutex<Connection>,
    readers: Mutex<Vec<Connection>>,
    capabilities: DbCapabilities,
    pub(crate) future_files: crate::library::scan::FutureFiles,
}

// Retain a few warm SQLite schemas. A fifth concurrent reader must never wait
// on a long FTS scan or on a reader that needs this connection for a nested call.
const MAX_IDLE_READERS: usize = 4;

impl Db {
    /// 打开（或创建）数据库：PRAGMA -> 迁移 -> 能力探针。
    pub fn open(path: &Path) -> Result<Self, ApiError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| io_err("创建数据目录失败", e))?;
        }

        let mut conn = Connection::open(path).map_err(|e| db_err("打开数据库失败", e))?;
        apply_pragmas(&conn)?;
        run_migrations(&mut conn, path)?;
        let capabilities = probe::detect(&conn);

        Ok(Self {
            path: path.to_path_buf(),
            write: Mutex::new(conn),
            readers: Mutex::new(Vec::with_capacity(MAX_IDLE_READERS)),
            capabilities,
            future_files: Default::default(),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn capabilities(&self) -> DbCapabilities {
        self.capabilities
    }

    /// 写操作串行化入口。调用方在闭包内开启事务并自行 commit/rollback。
    pub fn with_write<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        // Declared before the lock, so early returns and unwinding release
        // the writer before restoring the index thread's background priority.
        #[cfg(windows)]
        let priority = priority::writer_scope();
        let started = std::time::Instant::now();
        let mut guard = self
            .write
            .lock()
            .map_err(|_| ApiError::new(ApiErrorCode::Internal, "数据库写锁已中毒", true))?;
        let wait_us = started.elapsed().as_micros() as u64;
        let held = std::time::Instant::now();
        let result = f(&mut guard);
        drop(guard);
        let held_us = held.elapsed().as_micros() as u64;
        #[cfg(windows)]
        drop(priority);
        tracing::debug!(wait_us, held_us, "db.write");
        result
    }

    /// One short, conditional mutation. Take the WAL write reservation before
    /// reading the ownership token, even if another process has this library open.
    pub(crate) fn transaction<T>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        self.with_write(|conn| {
            let tx = conn
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(|e| db_err("开启事务失败", e))?;
            let value = f(&tx)?;
            tx.commit().map_err(|e| db_err("提交事务失败", e))?;
            Ok(value)
        })
    }

    /// Checkout and return are the only critical sections. Never pool an
    /// unfinished snapshot or a connection whose query failed.
    pub fn with_read<T>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let cached = self.readers.lock().unwrap_or_else(|e| e.into_inner()).pop();
        let conn = if let Some(reader) = cached {
            reader
        } else {
            let reader = Connection::open_with_flags(
                &self.path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_URI,
            )
            .map_err(|e| db_err("打开只读连接失败", e))?;
            reader
                .busy_timeout(std::time::Duration::from_secs(5))
                .map_err(|e| db_err("设置 busy_timeout 失败", e))?;
            reader
        };
        let result = f(&conn);
        if result.is_ok() && conn.is_autocommit() {
            let mut pool = self.readers.lock().unwrap_or_else(|e| e.into_inner());
            if pool.len() < MAX_IDLE_READERS {
                pool.push(conn);
            }
        }
        result
    }
}

fn apply_pragmas(conn: &Connection) -> Result<(), ApiError> {
    // journal_mode 会返回一行，必须用 query_row 而不是 execute。
    conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))
        .map_err(|e| db_err("设置 WAL 失败", e))?;
    for pragma in [
        "PRAGMA foreign_keys = ON",
        "PRAGMA busy_timeout = 5000",
        "PRAGMA synchronous = NORMAL",
    ] {
        conn.execute_batch(pragma)
            .map_err(|e| db_err("设置 PRAGMA 失败", e))?;
    }
    Ok(())
}

/// UTC 时间戳（ISO-8601，秒精度）。只需字典序可排序，因此不引入 chrono。
pub fn now_utc() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format_iso8601(now.as_secs() as i64)
}

fn format_iso8601(unix_secs: i64) -> String {
    let days = unix_secs.div_euclid(86_400);
    let secs_of_day = unix_secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        secs_of_day / 3600,
        (secs_of_day % 3600) / 60,
        secs_of_day % 60
    )
}

/// Howard Hinnant 的 civil_from_days 算法。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn run_migrations(conn: &mut Connection, path: &Path) -> Result<(), ApiError> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)",
    )
    .map_err(|e| db_err("创建 schema_migrations 失败", e))?;

    let latest = MIGRATIONS.last().unwrap().0;
    if migration::version(conn)? == latest {
        return Ok(());
    }
    // Re-read after acquiring the reservation in case another process won
    // the upgrade. All missing migrations must succeed or roll back together.
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| db_err("开启迁移事务失败", e))?;
    let current = migration::version(&tx)?;
    if current == latest {
        return Ok(());
    }
    if current > latest {
        return Err(ApiError::new(
            ApiErrorCode::Db,
            "数据库版本较新，请使用对应版本的 Legere",
            false,
        ));
    }

    let origin = if current > 0 {
        Some((
            migration::backup(&tx, path, current)?,
            migration::reading_data(&tx)?,
        ))
    } else {
        None
    };
    for (version, name, sql) in MIGRATIONS {
        if *version <= current {
            continue;
        }
        tx.execute_batch(sql)
            .map_err(|e| db_err("执行迁移 SQL 失败", e))?;
        tx.execute(
            "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
            rusqlite::params![version, name, now_utc()],
        )
        .map_err(|e| db_err("写入迁移版本失败", e))?;
    }
    if let Some((hash, expected)) = origin {
        if migration::reading_data(&tx)? != expected {
            return Err(ApiError::new(
                ApiErrorCode::Db,
                "升级后阅读记录不一致，已取消本次升级",
                false,
            ));
        }
        tx.execute(
            "INSERT INTO migration_origin(prior_version,sha256) VALUES(?1,?2)",
            rusqlite::params![current, hash],
        )
        .map_err(|e| db_err("登记原始备份失败", e))?;
    }
    migration::verify(&tx)?;
    tx.commit().map_err(|e| db_err("提交迁移事务失败", e))
}

pub(crate) fn db_err(context: &str, err: rusqlite::Error) -> ApiError {
    ApiError::new(ApiErrorCode::Db, "数据库错误", false).with_detail(format!("{context}: {err}"))
}

pub(crate) fn io_err(context: &str, err: std::io::Error) -> ApiError {
    let api: ApiError = DomainError::Io(err).into();
    api.with_detail(context.to_string())
}

// Publish a verified local file with no overwrite, even if a destination
// appeared while the backup or restore was in progress.
#[cfg(windows)]
fn publish_new(pending: &Path, dest: &Path) -> Result<(), ApiError> {
    use windows::{core::HSTRING, Win32::Storage::FileSystem::MoveFileW};
    let from = HSTRING::from(pending.as_os_str());
    let to = HSTRING::from(dest.as_os_str());
    // SAFETY: both strings are NUL-terminated and live through the call.
    unsafe { MoveFileW(&from, &to) }.map_err(|e| {
        ApiError::new(ApiErrorCode::Io, "无法发布已验证的数据库副本", false)
            .with_detail(e.to_string())
    })
}

#[cfg(not(windows))]
fn publish_new(pending: &Path, dest: &Path) -> Result<(), ApiError> {
    std::fs::hard_link(pending, dest).map_err(|e| io_err("无法发布已验证的数据库副本", e))?;
    let _ = std::fs::remove_file(pending);
    Ok(())
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod upgrade_tests;
