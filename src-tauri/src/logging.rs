// 桌面应用日志与目录探测。
//
// 关键约束（2026-11-18 事故）：release 构建是 windows_subsystem="windows"，没有控制台，
// 任何 panic 或 eprintln 用户都看不到。因此：
//   1) 日志目录必须有多级回退，不能因为首选目录不可写就整体失效；
//   2) 必须安装 panic hook，把崩溃原因落到文件，杜绝「双击后什么也没发生」。

use std::path::{Path, PathBuf};

use tracing_subscriber::{fmt, layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

pub const LOG_RETENTION_DAYS: u64 = 7;

/// 返回 (log_dir, guard)。guard 必须活到进程结束，否则滚动写入会被提前关闭。
pub struct LogGuard {
    _file_guard: tracing_appender::non_blocking::WorkerGuard,
    pub log_dir: PathBuf,
}

/// 按优先级尝试多个目录，第一个能创建的胜出。
pub fn init(candidates: &[PathBuf]) -> Result<LogGuard, std::io::Error> {
    let mut last_err: Option<std::io::Error> = None;
    for dir in candidates {
        match try_init_at(dir) {
            Ok(guard) => return Ok(guard),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("没有可用的日志目录")))
}

/// Never truncate a pre-existing file when probing a custom data/log path.
pub(crate) fn probe_directory(dir: &Path) -> std::io::Result<()> {
    use std::io::Write;
    std::fs::create_dir_all(dir)?;
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let probe = dir.join(format!(".legere-{}-{nonce}.probe", std::process::id()));
    let mut file = std::fs::File::create_new(&probe)?;
    let written = file.write_all(b"ok");
    drop(file);
    let removed = std::fs::remove_file(probe);
    written.and(removed)
}

fn try_init_at(log_dir: &Path) -> Result<LogGuard, std::io::Error> {
    probe_directory(log_dir)?;

    let appender = tracing_appender::rolling::daily(log_dir, "legere.log");
    let (non_blocking, guard) = tracing_appender::non_blocking(appender);
    let filter = EnvFilter::try_from_env("LEGERE_LOG").unwrap_or_else(|_| EnvFilter::new("info"));

    tracing_subscriber::registry()
        .with(filter)
        .with(fmt::layer().with_writer(non_blocking).with_ansi(false))
        .try_init()
        .ok();

    install_panic_hook(log_dir);
    purge_old_logs(log_dir, LOG_RETENTION_DAYS);

    Ok(LogGuard {
        _file_guard: guard,
        log_dir: log_dir.to_path_buf(),
    })
}

/// 崩溃原因落到文件：release 无控制台时这是唯一证据来源。
fn install_panic_hook(log_dir: &Path) {
    let path = log_dir.join("panic.log");
    std::panic::set_hook(Box::new(move |info| {
        let payload = info.payload();
        let msg = if let Some(s) = payload.downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = payload.downcast_ref::<String>() {
            s.clone()
        } else {
            "<非字符串 panic>".to_string()
        };
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown>".to_string());
        let line = format!("[panic] {location} :: {msg}\n");
        // 追加写，保留历史崩溃记录。
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            use std::io::Write;
            let _ = file.write_all(line.as_bytes());
        }
        eprintln!("{line}");
    }));
}

fn purge_old_logs(dir: &Path, keep_days: u64) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let daily = name.strip_prefix("legere.log.").is_some_and(|date| {
            date.len() == 10
                && date.bytes().enumerate().all(|(i, b)| {
                    if i == 4 || i == 7 {
                        b == b'-'
                    } else {
                        b.is_ascii_digit()
                    }
                })
        });
        if !daily && name != "panic.log" {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let Ok(age) = now.duration_since(modified) else {
            continue;
        };
        if age.as_secs() > keep_days * 24 * 60 * 60 && std::fs::remove_file(entry.path()).is_err() {
            tracing::warn!(path = ?entry.path(), "旧日志清理失败");
        }
    }
}

#[test]
fn custom_directory_keeps_unrelated_files_including_backups() {
    use std::{env, fs, time::UNIX_EPOCH};
    let dir = env::temp_dir().join(format!(
        "legere-logging-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&dir).unwrap();
    let keep = [
        ".write-probe",
        "legere.db",
        "legere-1.v1.bak",
        "legere.log.2026-01-01.keep",
    ];
    for name in keep.into_iter().chain(["legere.log.2026-01-01"]) {
        fs::write(dir.join(name), b"original").unwrap();
        fs::File::options()
            .write(true)
            .open(dir.join(name))
            .unwrap()
            .set_modified(UNIX_EPOCH)
            .unwrap();
    }
    probe_directory(&dir).unwrap();
    purge_old_logs(&dir, LOG_RETENTION_DAYS);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), keep.len());
    for name in keep {
        assert_eq!(fs::read(dir.join(name)).unwrap(), b"original");
    }
    fs::remove_dir_all(dir).unwrap();
}
