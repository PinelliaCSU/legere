// M10/M11 命令：索引任务控制与全局检索。

use tauri::State;

use crate::contracts::dto::{
    GlobalSearchPageDto, GlobalSearchParams, IndexStatusDto, SearchCountDto,
};
use crate::error::{ApiError, ApiErrorCode};
use crate::jobs::store;
// 命令函数名必须与契约一致（search_global / search_global_count），因此服务层函数起别名。
use crate::search::{search_count, search_global as run_search_global};
use crate::state::AppState;

const MAX_HITS_PER_DOC: i64 = 5;
const MAX_DOC_LIMIT: i64 = 50;

#[tauri::command]
pub async fn index_enqueue(
    state: State<'_, AppState>,
    document_id: i64,
    priority: Option<i32>,
) -> Result<serde_json::Value, ApiError> {
    let job_id = state
        .run_db(move |db| {
            db.transaction(|c| store::enqueue(c, document_id, priority.unwrap_or(10)))
        })
        .await?;
    state.index.notify();
    Ok(serde_json::json!({ "jobId": job_id }))
}

#[tauri::command]
pub async fn index_cancel(state: State<'_, AppState>, job_id: i64) -> Result<(), ApiError> {
    if state.run_db(move |db| store::cancel(db, job_id)).await? {
        state.index.notify();
        Ok(())
    } else {
        Err(ApiError::new(
            ApiErrorCode::NotFound,
            "找不到可取消的任务",
            false,
        ))
    }
}

#[tauri::command]
pub async fn index_status(state: State<'_, AppState>) -> Result<IndexStatusDto, ApiError> {
    let index = state.index.clone();
    state.run_db(move |db| index.status(db)).await
}

#[tauri::command]
pub async fn index_pause(
    state: State<'_, AppState>,
    paused: bool,
    source: Option<String>,
) -> Result<(), ApiError> {
    state.index.set_paused(paused, source.as_deref())
}

#[tauri::command]
pub async fn index_rebuild_all(
    state: State<'_, AppState>,
    root_id: Option<i64>,
) -> Result<serde_json::Value, ApiError> {
    let count = state
        .run_db(move |db| store::rebuild_all(db, root_id))
        .await?;
    state.index.notify();
    Ok(serde_json::json!({ "started": count > 0, "enqueued": count }))
}

fn validate_params(params: &GlobalSearchParams) -> Result<(), ApiError> {
    let q = params.query.trim();
    if q.is_empty() {
        return Ok(());
    }
    if q.chars().count() < 2 {
        // 单字查询在 token 级精确匹配下没有召回保证（裁决 T19），明确告知而不是默默返回 0。
        return Err(
            ApiError::new(ApiErrorCode::InvalidArg, "请输入至少 2 个字", false)
                .with_detail("单字查询无召回保证（token 级精确匹配）"),
        );
    }
    if params.hits_per_document > MAX_HITS_PER_DOC || params.hits_per_document < 1 {
        return Err(ApiError::new(ApiErrorCode::InvalidArg, "参数不合法", false)
            .with_detail("hitsPerDocument 必须在 1..=5"));
    }
    if params.document_limit > MAX_DOC_LIMIT || params.document_limit < 1 {
        return Err(ApiError::new(ApiErrorCode::InvalidArg, "参数不合法", false)
            .with_detail("documentLimit 必须在 1..=50"));
    }
    Ok(())
}

#[tauri::command]
pub async fn search_global(
    state: State<'_, AppState>,
    params: GlobalSearchParams,
) -> Result<GlobalSearchPageDto, ApiError> {
    validate_params(&params)?;
    state.run_db(move |db| run_search_global(db, &params)).await
}

#[tauri::command]
pub async fn search_global_count(
    state: State<'_, AppState>,
    params: GlobalSearchParams,
) -> Result<SearchCountDto, ApiError> {
    validate_params(&params)?;
    state.run_db(move |db| search_count(db, &params)).await
}
