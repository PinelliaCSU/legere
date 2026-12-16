//! Fail closed for test launches. Production (no LEGERE_TEST_ROOT) keeps the
//! portable installation's normal path fallbacks.
use std::{
    env, fs, io,
    io::Write,
    path::{Path, PathBuf},
};

pub struct TestPaths {
    root: PathBuf,
    pub data: PathBuf,
    pub logs: PathBuf,
    pub webview: PathBuf,
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "测试路径必须是独立临时根下的 data、logs、webview，禁止使用备用目录",
    )
}

fn direct_child(root: &Path, value: &Path, name: &str) -> io::Result<PathBuf> {
    let path = value.canonicalize()?;
    if !value.is_absolute() || path != root.join(name) || !path.is_dir() {
        return Err(invalid());
    }
    // Use a fresh file rather than following an existing probe link.
    let probe = path.join(format!(".probe-{}", std::process::id()));
    fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&probe)?;
    fs::remove_file(probe)?;
    Ok(path)
}

impl TestPaths {
    pub fn from_env() -> io::Result<Option<Self>> {
        let Some(root) = env::var_os("LEGERE_TEST_ROOT") else {
            return Ok(None);
        };
        let get = |key: &str| env::var_os(key).map(PathBuf::from).ok_or_else(invalid);
        let paths = Self::validate(
            &env::temp_dir(),
            &PathBuf::from(root),
            &get("LEGERE_DATA_DIR")?,
            &get("LEGERE_LOG_DIR")?,
            &get("LEGERE_WEBVIEW_DATA_DIR")?,
        )?;
        if let Some(dir) = env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
            if PathBuf::from(dir).canonicalize()? != paths.webview {
                return Err(invalid());
            }
        }
        if env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
            .unwrap_or_default()
            .to_lowercase()
            .contains("user-data-dir")
        {
            return Err(invalid());
        }
        Ok(Some(paths))
    }

    fn validate(
        temp: &Path,
        root: &Path,
        data: &Path,
        logs: &Path,
        webview: &Path,
    ) -> io::Result<Self> {
        let base = root.canonicalize()?;
        if !root.is_absolute()
            || base.parent() != Some(temp.canonicalize()?.as_path())
            || !base
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.starts_with("legere-") && n.len() > 10)
        {
            return Err(invalid());
        }
        let paths = Self {
            data: direct_child(&base, data, "data")?,
            logs: direct_child(&base, logs, "logs")?,
            webview: direct_child(&base, webview, "webview")?,
            root: base,
        };
        // A restarted isolated process may reuse a plain marker. Never write
        // through an existing file (including a symlink or hard link).
        let marker = paths.root.join("ready.json");
        match fs::symlink_metadata(&marker) {
            Ok(meta) if meta.is_file() => fs::remove_file(marker)?,
            Ok(_) => return Err(invalid()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        for path in [&paths.data, &paths.logs, &paths.webview] {
            for entry in fs::read_dir(path)? {
                let entry = entry?;
                if entry.file_type()?.is_symlink()
                    || entry.path().canonicalize()?.parent() != Some(path)
                {
                    return Err(invalid());
                }
            }
        }
        Ok(paths)
    }

    pub fn ready(&self, db: &Path, log: &Path) -> io::Result<()> {
        if db.canonicalize()? != self.data.join("legere.db") || log.canonicalize()? != self.logs {
            return Err(invalid());
        }
        let body = serde_json::json!({
            "pid": std::process::id(), "database": db, "logs": log, "webview": self.webview
        });
        fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(self.root.join("ready.json"))?
            .write_all(body.to_string().as_bytes())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_fallbacks_and_reused_siblings() {
        let temp = env::temp_dir();
        let root = temp.join(format!("legere-paths-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let [data, logs, webview] = ["data", "logs", "webview"].map(|name| root.join(name));
        for dir in [&data, &logs, &webview] {
            fs::create_dir(dir).unwrap();
        }
        assert!(TestPaths::validate(&temp, &root, &data, &logs, &webview).is_ok());
        assert!(TestPaths::validate(&temp, &root, &data, &data, &webview).is_err());
        assert!(TestPaths::validate(&temp, &root, &data, &logs, &temp).is_err());
        assert!(TestPaths::validate(&root, &root, &data, &logs, &webview).is_err());
        let db = data.join("legere.db");
        fs::write(&db, b"test").unwrap();
        let marker = root.join("ready.json");
        fs::hard_link(&db, &marker).unwrap();
        let paths = TestPaths::validate(&temp, &root, &data, &logs, &webview).unwrap();
        paths.ready(&db, &logs).unwrap();
        assert_eq!(fs::read(&db).unwrap(), b"test");
        assert!(paths.ready(&db, &logs).is_err());
        fs::remove_file(&marker).unwrap();
        fs::create_dir(&marker).unwrap();
        assert!(TestPaths::validate(&temp, &root, &data, &logs, &webview).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
