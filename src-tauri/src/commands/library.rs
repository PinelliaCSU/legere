// M04 命令：库根管理、扫描、文档列表/详情/打开地址。
//
// pdf:// 的 URL 必须返回**当前平台可用形态**（契约 R21）：
// Windows 用 http://pdf.localhost/doc/{id}，其它平台用 pdf://localhost/doc/{id}。

use std::path::Path;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::contracts::dto::{
    DirectoryPageDto, DirectoryQuery, DocumentDetailDto, DocumentDto, DocumentQuery,
    DocumentSourceDto, LibraryResumeDto, LibraryRootDto, PageDto, ReadingHistoryItem,
    ScanOutcomeDto, ScanStartedDto,
};
use crate::contracts::evt::{LibraryChangeKind, LibraryChangedEvent, E_LIBRARY_CHANGED};
use crate::db::repo::{DocumentRepo, LibraryRootRepo, SqlRepos};
use crate::db::{catalog, db_err, Db};
use crate::error::{ApiError, ApiErrorCode};
use crate::index::source::{matches_registered_object, FileVersion};
use crate::library::{ensure_root_dir, roots::RootPlan, scan::root_lock, watch};
use crate::state::AppState;

const MAX_LIMIT: i64 = 200;

/// 平台映射后的协议 URL（R21）。
pub fn document_url_for(id: i64, mtime_ms: i64) -> String {
    if cfg!(windows) {
        format!("http://pdf.localhost/doc/{id}?v={mtime_ms}")
    } else {
        format!("pdf://localhost/doc/{id}?v={mtime_ms}")
    }
}

#[tauri::command]
pub async fn library_root_list(
    state: State<'_, AppState>,
) -> Result<Vec<LibraryRootDto>, ApiError> {
    state
        .run_db(|db| db.with_read(|conn| LibraryRootRepo::list(&SqlRepos, conn)))
        .await
}

fn changed(app: &AppHandle, id: i64, kind: LibraryChangeKind) {
    let _ = app.emit(
        E_LIBRARY_CHANGED,
        LibraryChangedEvent {
            kinds: vec![kind],
            document_ids: Vec::new(),
            root_id: Some(id),
        },
    );
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| ApiError::internal(format!("文献库操作线程异常: {e}")))?
}

#[tauri::command]
pub async fn library_root_add(app: AppHandle, path: String) -> Result<LibraryRootDto, ApiError> {
    blocking(move || {
        let dir = ensure_root_dir(&path)?;
        let display = dir
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or(path);
        let normalized = dir.to_string_lossy().replace('\\', "/");
        let state = app.state::<AppState>();
        let db = state.db()?;
        let root = RootPlan::prepare(&db, &normalized, None)?.add(&db, &display)?;
        let lock = root_lock(&db, root.id);
        let _guard = lock
            .lock()
            .map_err(|_| ApiError::internal("扫描锁不可用"))?;
        let current = db.with_read(|conn| LibraryRootRepo::get(&SqlRepos, conn, root.id))?;
        if current.enabled && current.path == root.path {
            watch::install(&app, root.id, root.path.clone().into());
        }
        changed(&app, root.id, LibraryChangeKind::Added);
        Ok(current)
    })
    .await
}

#[tauri::command]
pub async fn library_root_remove(app: AppHandle, id: i64, purge: bool) -> Result<(), ApiError> {
    blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db()?;
        let lock = root_lock(&db, id);
        let _guard = lock
            .lock()
            .map_err(|_| ApiError::internal("扫描锁不可用"))?;
        db.transaction(|tx| SqlRepos.remove(tx, id))?;
        state.drop_watcher(id);
        state.pdf_cache.clear();
        state.index.notify();
        changed(&app, id, LibraryChangeKind::Removed);
        if purge {
            db.with_write(|conn| {
                conn.execute_batch("VACUUM")
                    .map_err(|e| db_err("空间回收失败", e))
            })?;
        }
        Ok(())
    })
    .await
}

fn targets(db: &Db, root_id: Option<i64>) -> Result<Vec<LibraryRootDto>, ApiError> {
    db.with_read(|conn| {
        let all = LibraryRootRepo::list(&SqlRepos, conn)?;
        Ok(all
            .into_iter()
            .filter(|root| root.enabled && root_id.is_none_or(|id| id == root.id))
            .collect())
    })
}

fn scan_selected(app: &AppHandle, roots: Vec<LibraryRootDto>) -> Result<ScanOutcomeDto, ApiError> {
    let mut total = ScanOutcomeDto::default();
    let mut last_failure = None;
    let mut completed = false;
    for root in roots {
        match watch::explicit_scan(app, root.id, Path::new(&root.path)) {
            Ok(out) => {
                completed = true;
                total.scanned += out.scanned as i64;
                total.added += out.added as i64;
                total.updated += out.updated as i64;
                total.revived += out.revived as i64;
                total.removed += out.removed as i64;
                total.incomplete_roots += i64::from(out.incomplete);
                total.settling += out.settling as i64;
            }
            Err(err) => {
                total.incomplete_roots += 1;
                tracing::warn!(root_id=root.id, ?err.code, "文献库暂未完成扫描");
                last_failure = Some(err);
            }
        }
    }
    if !completed {
        if let Some(err) = last_failure {
            return Err(err);
        }
    }
    Ok(total)
}

#[tauri::command]
pub async fn library_scan_start(
    app: AppHandle,
    state: State<'_, AppState>,
    root_id: Option<i64>,
) -> Result<ScanStartedDto, ApiError> {
    let roots = state.run_db(move |db| targets(db, root_id)).await?;
    if roots.is_empty() {
        return Ok(ScanStartedDto {
            started: false,
            reason: Some("没有可扫描的文献库".into()),
        });
    }
    tauri::async_runtime::spawn_blocking(move || {
        // 显式刷新和此处共用同一进度与错误广播路径。
        let _ = scan_selected(&app, roots);
    });
    Ok(ScanStartedDto {
        started: true,
        reason: None,
    })
}

#[tauri::command]
pub async fn library_scan_now(
    app: AppHandle,
    state: State<'_, AppState>,
    root_id: Option<i64>,
) -> Result<ScanOutcomeDto, ApiError> {
    let roots = state.run_db(move |db| targets(db, root_id)).await?;
    blocking(move || scan_selected(&app, roots)).await
}

/// 弹出系统文件管理器窗口选择文献库目录（替代让用户手输绝对路径）。
///
/// 对话框会阻塞所在线程，所以必须放在阻塞线程池里，不能占用 async 运行时。
#[tauri::command]
pub async fn library_pick_folder() -> Result<Option<String>, ApiError> {
    tauri::async_runtime::spawn_blocking(crate::library::pick_folder)
        .await
        .map_err(|err| ApiError::internal(format!("目录选择线程异常: {err}")))?
}

#[tauri::command]
pub async fn document_list(
    state: State<'_, AppState>,
    query: DocumentQuery,
) -> Result<PageDto<DocumentDto>, ApiError> {
    state
        .run_db(move |db| catalog::snapshot(db, |conn| catalog::list(conn, &query)))
        .await
}

#[tauri::command]
pub async fn library_directory(
    state: State<'_, AppState>,
    query: DirectoryQuery,
) -> Result<DirectoryPageDto, ApiError> {
    state.run_db(move |db| catalog::directory(db, &query)).await
}

#[tauri::command]
pub async fn library_resume(state: State<'_, AppState>) -> Result<LibraryResumeDto, ApiError> {
    state.run_db(catalog::resume).await
}

#[tauri::command]
pub async fn document_reading_history(
    state: State<'_, AppState>,
    current_id: i64,
) -> Result<Vec<ReadingHistoryItem>, ApiError> {
    state
        .run_db(move |db| db.with_read(|conn| SqlRepos.reading_history(conn, current_id)))
        .await
}

#[tauri::command]
pub async fn document_recent(
    state: State<'_, AppState>,
    limit: i64,
) -> Result<Vec<DocumentDto>, ApiError> {
    let limit = limit.clamp(1, MAX_LIMIT);
    state
        .run_db(move |db| db.with_read(|conn| SqlRepos.list_recent(conn, limit)))
        .await
}

#[tauri::command]
pub async fn document_get(
    state: State<'_, AppState>,
    id: i64,
) -> Result<DocumentDetailDto, ApiError> {
    state
        .run_db(move |db| catalog::snapshot(db, |conn| SqlRepos.get_detail(conn, id)))
        .await
}

#[tauri::command]
pub async fn document_url(
    state: State<'_, AppState>,
    id: i64,
) -> Result<DocumentSourceDto, ApiError> {
    state.run_db(move |db| document_source(db, id)).await
}

pub fn document_source(db: &crate::db::Db, id: i64) -> Result<DocumentSourceDto, ApiError> {
    let (path, page_count, file_name, mtime_ms, revision, identity) = db.with_read(|conn| {
        conn.query_row(
            "SELECT d.abs_path,d.page_count,d.file_name,d.mtime_ms,d.source_rev,d.file_identity
             FROM documents d JOIN library_roots r ON d.library_root_id=r.id
             WHERE d.id=?1 AND d.deleted_at IS NULL AND r.enabled=1",
            [id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => {
                ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false)
            }
            other => crate::db::db_err("读取文献版本失败", other),
        })
    })?;
    let version = FileVersion::at_path(Path::new(&path)).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => {
            ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false)
        }
        std::io::ErrorKind::PermissionDenied => {
            ApiError::new(ApiErrorCode::Permission, "没有访问权限", false)
        }
        _ => crate::db::io_err("读取文献版本失败", err),
    })?;
    if !matches_registered_object(identity.as_deref(), &version.identity) {
        return Err(ApiError::new(
            ApiErrorCode::Busy,
            "文献路径已变化，请刷新文献库后重试",
            true,
        ));
    }
    Ok(DocumentSourceDto {
        url: format!("{}&rev={revision}", document_url_for(id, mtime_ms)),
        size_bytes: version.size,
        page_count,
        file_name,
    })
}

/// Read the registered source, not an arbitrary path supplied by the WebView.
pub(crate) fn read_text_document(db: &Db, id: i64) -> Result<Vec<String>, ApiError> {
    let lookup = || {
        db.with_read(|conn| {
        conn.query_row(
            "SELECT d.abs_path,d.source_rev,d.file_identity FROM documents d JOIN library_roots r
             ON d.library_root_id=r.id WHERE d.id=?1 AND d.deleted_at IS NULL AND r.enabled=1",
            [id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, Option<String>>(2)?)),
        ).map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false),
            other => db_err("读取文本来源失败", other),
        })
    })
    };
    let original = lookup()?;
    let path = Path::new(&original.0);
    let format = crate::library::text_format(path)
        .ok_or_else(|| ApiError::new(ApiErrorCode::Unsupported, "该文献不是文本文件", false))?;
    let changed = || ApiError::new(ApiErrorCode::Busy, "文献已变化，请重新打开", true);
    let mut file = std::fs::File::open(path).map_err(|e| crate::db::io_err("打开文本失败", e))?;
    let before = FileVersion::read(&file).map_err(|e| crate::db::io_err("读取文本版本失败", e))?;
    if !matches_registered_object(original.2.as_deref(), &before.identity) {
        return Err(changed());
    }
    let pages = crate::index::plain_text::read_pages(&mut file, format);
    let after = FileVersion::read(&file).map_err(|e| crate::db::io_err("校验文本版本失败", e))?;
    if after != before
        || FileVersion::at_path(path).ok().as_ref() != Some(&before)
        || lookup()? != original
    {
        return Err(changed());
    }
    pages
}

#[tauri::command]
pub async fn document_text(state: State<'_, AppState>, id: i64) -> Result<Vec<String>, ApiError> {
    state.run_db(move |db| read_text_document(db, id)).await
}

#[tauri::command]
pub async fn document_touch_opened(state: State<'_, AppState>, id: i64) -> Result<(), ApiError> {
    state
        .run_db(move |db| db.with_write(|conn| SqlRepos.touch_opened(conn, id)))
        .await
}

#[tauri::command]
pub async fn document_record_delete(app: AppHandle, id: i64) -> Result<(), ApiError> {
    blocking(move || {
        let state = app.state::<AppState>();
        let db = state.db()?;
        // A missing file may already have been soft-deleted by the watcher.
        let root_id = db.with_read(|conn| {
            conn.query_row(
                "SELECT library_root_id FROM documents WHERE id=?1",
                [id],
                |row| row.get(0),
            )
            .map_err(|err| match err {
                rusqlite::Error::QueryReturnedNoRows => {
                    ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false)
                }
                err => db_err("读取文献所在库失败", err),
            })
        })?;
        let lock = root_lock(&db, root_id);
        let _guard = lock
            .lock()
            .map_err(|_| ApiError::internal("扫描锁不可用"))?;
        db.transaction(|tx| SqlRepos.delete_record(tx, id))?;
        state.pdf_cache.invalidate(id);
        state.index.notify();
        changed(&app, root_id, LibraryChangeKind::Removed);
        Ok(())
    })
    .await
}

/// 更新文献库显示名（docs/05 §3.2）。
///
/// 路径变更不走这里 —— 换文件夹等于换内容，必须走 library_root_replace（R23），
/// 否则旧路径下的文档记录会留在库里，正是「改了文献库但旧文献还在」的成因。
#[tauri::command]
pub async fn library_root_update(
    app: AppHandle,
    state: State<'_, AppState>,
    id: i64,
    display_name: String,
) -> Result<LibraryRootDto, ApiError> {
    let root = state
        .run_db(move |db| db.transaction(|tx| SqlRepos.rename(tx, id, &display_name)))
        .await?;
    changed(&app, id, LibraryChangeKind::Updated);
    Ok(root)
}

/// 替换根后不沿用旧文档记录。相同目录保留原库及用户进度。
#[tauri::command]
pub async fn library_root_replace(
    app: AppHandle,
    id: i64,
    path: String,
) -> Result<LibraryRootDto, ApiError> {
    blocking(move || {
        let dir = ensure_root_dir(&path)?;
        let normalized = dir.to_string_lossy().replace('\\', "/");
        let state = app.state::<AppState>();
        let db = state.db()?;
        let plan = RootPlan::prepare(&db, &normalized, Some(id))?;
        let lock = root_lock(&db, id);
        let _guard = lock
            .lock()
            .map_err(|_| ApiError::internal("扫描锁不可用"))?;
        let (root, replaced) = plan.replace(&db, id)?;
        if !replaced {
            return Ok(root);
        }
        state.pdf_cache.clear();
        state.index.notify();
        watch::install(&app, id, root.path.clone().into());
        changed(&app, id, LibraryChangeKind::Removed);
        Ok(root)
    })
    .await
}

#[cfg(test)]
pub(crate) fn replace_root(
    db: &Db,
    id: i64,
    path: &str,
) -> Result<(LibraryRootDto, bool), ApiError> {
    RootPlan::prepare(db, path, Some(id))?.replace(db, id)
}

#[cfg(test)]
mod protocol_url_tests {
    use super::document_url_for;
    use crate::protocol::parse_document_id;

    #[test]
    fn document_url_for_round_trips_through_protocol_parser() {
        // 命令产出的 URL 必须被 pdf:// handler 的解析器认出同一个 id（R21 + docs/05 §6）。
        for id in [1i64, 17, 4_294_967_296] {
            let url = document_url_for(id, 1_700_000_000_000);
            assert_eq!(
                parse_document_id(&url),
                Some(id),
                "协议解析器认不出命令产出的 URL: {url}"
            );
            assert!(
                url.contains(&format!("/doc/{id}")),
                "URL 必须带 /doc/{{id}}: {url}"
            );
            assert!(
                url.starts_with("pdf://doc/")
                    || url.starts_with("pdf://localhost/")
                    || url.starts_with("http://pdf.localhost/"),
                "平台形态不符: {url}"
            );
        }

        // handler 必须同时接受三种形态并解析出同一 id。
        for uri in [
            "pdf://doc/17",
            "pdf://localhost/doc/17",
            "http://pdf.localhost/doc/17",
        ] {
            assert_eq!(parse_document_id(uri), Some(17), "{uri}");
        }
    }
}
