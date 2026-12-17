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

fn redirected(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn plain_directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || redirected(&metadata) {
        return Err(invalid());
    }
    Ok(())
}

#[cfg(windows)]
fn single_link(path: &Path, _metadata: &fs::Metadata) -> io::Result<bool> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        },
    };
    // A WebView profile may still have exclusive content locks. Request no
    // data access, allow all sharing and inspect the final entry itself.
    let file = fs::OpenOptions::new()
        .access_mode(0)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE).0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns a valid handle and info is writable for this call.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
        .map_err(|_| io::Error::last_os_error())?;
    Ok(info.nNumberOfLinks == 1 && info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0)
}

#[cfg(unix)]
fn single_link(_path: &Path, metadata: &fs::Metadata) -> io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    Ok(metadata.nlink() == 1)
}

#[cfg(not(any(windows, unix)))]
fn single_link(_path: &Path, _metadata: &fs::Metadata) -> io::Result<bool> {
    Err(invalid())
}

// Canonical paths alone cannot distinguish two names for the same SQLite
// file. Check all existing writable descendants before any log or DB opens.
fn validate_tree(path: &Path) -> io::Result<()> {
    let mut pending = vec![path.to_owned()];
    while let Some(dir) = pending.pop() {
        plain_directory(&dir)?;
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if redirected(&meta) {
                return Err(invalid());
            }
            if meta.is_dir() {
                pending.push(entry.path());
            } else if !meta.is_file() || !single_link(&entry.path(), &meta)? {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

fn direct_child(root: &Path, base: &Path, value: &Path, name: &str) -> io::Result<PathBuf> {
    let path = base.join(name);
    if value != root.join(name) && value != path {
        return Err(invalid());
    }
    plain_directory(&path)?;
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
        let webview = get("LEGERE_WEBVIEW_DATA_DIR")?;
        let paths = Self::validate(
            &env::temp_dir(),
            &PathBuf::from(root),
            &get("LEGERE_DATA_DIR")?,
            &get("LEGERE_LOG_DIR")?,
            &webview,
        )?;
        if let Some(dir) = env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
            let dir = PathBuf::from(dir);
            if dir != webview && dir != paths.webview {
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
        let trusted = temp.canonicalize()?;
        if !root.is_absolute()
            || (root.parent() != Some(temp) && root.parent() != Some(trusted.as_path()))
            || !root
                .file_name()
                .and_then(|s| s.to_str())
                .is_some_and(|n| n.starts_with("legere-") && n.len() > 10)
        {
            return Err(invalid());
        }
        plain_directory(root)?;
        let base = root.canonicalize()?;
        if base.parent() != Some(trusted.as_path()) {
            return Err(invalid());
        }
        let paths = Self {
            data: direct_child(root, &base, data, "data")?,
            logs: direct_child(root, &base, logs, "logs")?,
            webview: direct_child(root, &base, webview, "webview")?,
            root: base,
        };
        // A restarted isolated process may reuse a plain marker. Never write
        // through an existing file (including a symlink or hard link).
        let marker = paths.root.join("ready.json");
        match fs::symlink_metadata(&marker) {
            Ok(meta) if meta.is_file() && !redirected(&meta) => fs::remove_file(marker)?,
            Ok(_) => return Err(invalid()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        for path in [&paths.data, &paths.logs, &paths.webview] {
            validate_tree(path)?;
        }
        Ok(paths)
    }

    pub fn ready(&self, db: &Path, log: &Path) -> io::Result<()> {
        plain_directory(log)?;
        let metadata = fs::symlink_metadata(db)?;
        if !metadata.is_file() || redirected(&metadata) || !single_link(db, &metadata)? {
            return Err(invalid());
        }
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
    fn rejects_shared_database_sidecars_logs_and_nested_profile_files_before_startup() {
        let temp = env::temp_dir();
        let root = temp.join(format!("legere-links-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let [data, logs, webview] = ["data", "logs", "webview"].map(|name| root.join(name));
        for dir in [&data, &logs, &webview] {
            fs::create_dir(dir).unwrap();
        }
        let profile = webview.join("EBWebView").join("Default");
        fs::create_dir_all(&profile).unwrap();
        let validate = || TestPaths::validate(&temp, &root, &data, &logs, &webview);
        // This synthetic v1 predecessor lives outside all three writable
        // subtrees. Never call the migrating Db::open on one of its aliases.
        let fixture = root.join("source.sqlite");
        {
            let db = rusqlite::Connection::open(&fixture).unwrap();
            db.execute_batch(
                "CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT, applied_at TEXT);
                 INSERT INTO schema_migrations VALUES(1,'001_init','2026-12-01');",
            )
            .unwrap();
            db.execute_batch(include_str!("../migrations/001_init.sql"))
                .unwrap();
        }
        let original = fs::read(&fixture).unwrap();
        let database = data.join("legere.db");
        for alias in [
            database.clone(),
            data.join("legere.db-wal"),
            data.join("legere.db-shm"),
            data.join("legere.db-journal"),
            data.join("legere.worker.lock"),
            logs.join("panic.log"),
            logs.join("legere.log.2026-12-01"),
            profile.join("History"),
        ] {
            fs::hard_link(&fixture, &alias).unwrap();
            assert!(matches!(validate(), Err(err) if err.kind() == io::ErrorKind::InvalidInput));
            assert_eq!(fs::read(&fixture).unwrap(), original);
            fs::remove_file(alias).unwrap();
        }
        fs::copy(&fixture, &database).unwrap();
        let paths = validate().unwrap();
        let second = root.join("unexpected-copy");
        fs::hard_link(&database, &second).unwrap();
        assert!(paths.ready(&database, &logs).is_err());
        assert!(!root.join("ready.json").exists());
        fs::remove_file(second).unwrap();
        paths.ready(&database, &logs).unwrap();
        assert_eq!(fs::read(fixture).unwrap(), original);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn webview_exclusive_content_lock_allows_metadata_validation() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = env::temp_dir().join(format!("legere-profile-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let lock = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(dir.join("LOCK"))
            .unwrap();
        validate_tree(&dir).unwrap();
        drop(lock);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn never_follows_a_nested_link_to_a_different_directory() {
        use std::os::unix::fs::symlink;
        let root = env::temp_dir().join(format!("legere-nested-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let profile = root.join("profile");
        let other = root.join("other");
        fs::create_dir(&profile).unwrap();
        fs::create_dir(&other).unwrap();
        symlink(&other, profile.join("Default")).unwrap();
        assert!(validate_tree(&profile).is_err());
        fs::remove_dir_all(root).unwrap();
    }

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
