pub mod index;
pub mod library;
pub mod misc;

// Command 层只做参数校验 + DTO 转换，不写 SQL、不解析 PDF（docs/03 §M01）。
//
// 数据库可能不可用（目录不可写、迁移失败等）：此时返回 E_DB + detail，
// 让前端把原因显示出来 —— 绝不 panic、绝不静默。

use tauri::State;

use crate::contracts::dto::{AppInfoDto, IntegrityReportDto, PingDto};
use crate::error::ApiError;
use crate::state::AppState;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[tauri::command]
pub async fn ping() -> Result<PingDto, ApiError> {
    Ok(PingDto {
        ok: true,
        version: VERSION.to_string(),
    })
}

/// Report the actual offline extraction engine used by the index worker.
#[tauri::command]
pub async fn app_info(state: State<'_, AppState>) -> Result<AppInfoDto, ApiError> {
    let data_dir = state.data_dir.clone();
    let db_path = data_dir.join("legere.db");

    let (fts_enabled, contentless_delete) = state.with_db(|db| {
        let caps = db.capabilities();
        Ok((caps.fts5, caps.contentless_delete))
    })?;

    Ok(AppInfoDto {
        version: VERSION.to_string(),
        data_dir: data_dir.to_string_lossy().to_string(),
        db_path: db_path.to_string_lossy().to_string(),
        fts_enabled,
        contentless_delete,
        text_engine: "lopdf".to_string(),
    })
}

#[tauri::command]
pub async fn db_integrity_check(
    state: State<'_, AppState>,
) -> Result<IntegrityReportDto, ApiError> {
    state.run_db(crate::db::integrity::check).await
}
