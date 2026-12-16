//! Match the object we actually read as well as the path recorded by the scanner.
//! Size and millisecond mtime alone do not identify Save-As / replace operations.
use crate::db::io_err;
use crate::error::ApiError;
use std::fs::File;
use std::io;
use std::path::Path;
use std::time::UNIX_EPOCH;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FileVersion {
    pub size: i64,
    pub mtime: i64,
    pub identity: String,
}

impl FileVersion {
    pub fn read(file: &File) -> io::Result<Self> {
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "文献路径不是普通文件",
            ));
        }
        let mtime = meta
            .modified()?
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64;
        Ok(Self {
            size: meta.len() as i64,
            mtime,
            identity: file_identity_from_handle(file)?,
        })
    }

    // Metadata-only opens avoid forcing cloud hydration and scanning the
    // contents of thousands of PDFs during an incremental inventory.
    #[cfg(windows)]
    pub fn at_path(path: &Path) -> io::Result<Self> {
        use std::os::windows::fs::OpenOptionsExt;
        use windows::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES;
        let file = std::fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES.0)
            .open(path)?;
        Self::read(&file)
    }

    #[cfg(not(windows))]
    pub fn at_path(path: &Path) -> io::Result<Self> {
        Self::read(&File::open(path)?)
    }
}

pub fn file_identity(path: &Path) -> Result<String, ApiError> {
    FileVersion::at_path(path)
        .map(|version| version.identity)
        .map_err(|e| io_err("读取文件身份失败", e))
}

/// A rename changes metadata timestamps, but not the native file id. Only
/// an unambiguous one-to-one match should move a document's reading records.
pub(crate) fn stable_file_key(identity: &str) -> &str {
    // NTFS file-system tunneling can assign the previous occupant's creation
    // time when renaming a file onto a recently used name. Match moves by
    // volume/device and native file number only. Version checks still compare
    // the complete identity, including creation and change timestamps.
    if !cfg!(any(windows, unix)) {
        return identity;
    }
    identity
        .match_indices('-')
        .nth(1)
        .map_or(identity, |(end, _)| &identity[..end])
}

/// A missing book's native number may be reused. Require the same length
/// and full-resolution write time as well. Ignore only rename metadata,
/// including a creation time inherited from the target name on NTFS.
pub(crate) fn same_saved_file(old: &str, current: &str, target: Option<&str>) -> bool {
    if old == current {
        return true;
    }
    if stable_file_key(old) != stable_file_key(current) {
        return false;
    }
    #[cfg(windows)]
    {
        fn fields(id: &str) -> Option<(&str, &str, &str)> {
            let mut parts = id.split('-').skip(2);
            let created = parts.next()?;
            let modified = parts.next()?;
            let length = parts.nth(1)?; // Skip ChangeTime.
            parts
                .next()
                .is_none()
                .then_some((created, modified, length))
        }
        let (Some((created, modified, len)), Some((now, written, size))) =
            (fields(old), fields(current))
        else {
            return false;
        };
        modified == written
            && len == size
            && (created == now
                || target
                    .filter(|id| stable_file_key(id) != stable_file_key(old))
                    .and_then(fields)
                    .is_some_and(|(inherited, _, _)| now == inherited))
    }
    #[cfg(unix)]
    {
        let _ = target;
        fn fields(id: &str) -> Option<(&str, &str, &str)> {
            let mut parts = id.split('-').skip(2);
            let sec = parts.next()?;
            let nsec = parts.next()?;
            let length = parts.nth(2)?; // Skip ctime and ctime_nsec.
            parts.next().is_none().then_some((sec, nsec, length))
        }
        fields(old).is_some_and(|version| Some(version) == fields(current))
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = target;
        false
    }
}

/// Reading a registered book must not expose a different book that has taken
/// its path. A same-object edit remains readable with a new ETag. Legacy rows
/// do not acquire an identity until the first inventory or verified open.
pub(crate) fn matches_registered_object(registered: Option<&str>, current: &str) -> bool {
    registered.is_none_or(|key| stable_file_key(key) == stable_file_key(current))
}

#[cfg(windows)]
pub fn file_identity_from_handle(file: &File) -> io::Result<String> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{
            FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
            BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
        },
    };
    let handle = HANDLE(file.as_raw_handle());
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: File owns a live borrowed handle and both output structs have the
    // exact size and alignment required by the selected Win32 information class.
    unsafe {
        GetFileInformationByHandle(handle, &mut info).map_err(|_| io::Error::last_os_error())?;
        // Some network shares omit ChangeTime. The volume and object id still
        // distinguish replacements, even when the previous mtime is restored.
        let _ = GetFileInformationByHandleEx(
            handle,
            FileBasicInfo,
            (&mut basic as *mut FILE_BASIC_INFO).cast(),
            std::mem::size_of::<FILE_BASIC_INFO>() as u32,
        );
    }
    let pair = |hi: u32, lo: u32| ((hi as u64) << 32) | lo as u64;
    Ok(format!(
        "{:x}-{:x}-{:x}-{:x}-{:x}-{:x}",
        info.dwVolumeSerialNumber,
        pair(info.nFileIndexHigh, info.nFileIndexLow),
        pair(
            info.ftCreationTime.dwHighDateTime,
            info.ftCreationTime.dwLowDateTime
        ),
        pair(
            info.ftLastWriteTime.dwHighDateTime,
            info.ftLastWriteTime.dwLowDateTime
        ),
        basic.ChangeTime,
        pair(info.nFileSizeHigh, info.nFileSizeLow),
    ))
}

#[cfg(unix)]
pub fn file_identity_from_handle(file: &File) -> io::Result<String> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata()?;
    Ok(format!(
        "{:x}-{:x}-{:x}-{:x}-{:x}-{:x}-{:x}",
        m.dev(),
        m.ino(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec(),
        m.len()
    ))
}

#[cfg(not(any(unix, windows)))]
pub fn file_identity_from_handle(file: &File) -> io::Result<String> {
    use std::hash::{Hash, Hasher};
    use std::io::{Read, Seek};
    // The desktop targets have native object ids. On other targets use a content
    // digest without changing the caller's handle position.
    let mut file = file;
    let cursor = file.stream_position()?;
    let result = (|| {
        file.rewind()?;
        let mut buffer = [0; 65536];
        let mut h = std::collections::hash_map::DefaultHasher::new();
        loop {
            let n = file.read(&mut buffer)?;
            if n == 0 {
                break;
            }
            buffer[..n].hash(&mut h);
        }
        Ok(format!("{:x}", h.finish()))
    })();
    file.seek(std::io::SeekFrom::Start(cursor))?;
    result
}
