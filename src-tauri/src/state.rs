//! Move only a shared handle across the state lock. SQL, parsing, disk access
//! and UI event delivery must never run while it is held.
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Instant,
};

use crate::{
    db::Db,
    error::{ApiError, ApiErrorCode},
    library::watch::RootWatch,
};

pub struct AppState {
    pub data_dir: PathBuf,
    db: Mutex<Option<Arc<Db>>>,
    db_error: Mutex<Option<String>>,
    pub watchers: Mutex<HashMap<i64, RootWatch>>,
    pub index: Arc<crate::jobs::IndexService>,
    pub pdf_cache: crate::protocol::cache::DocCache,
}

impl AppState {
    pub fn new(data_dir: PathBuf) -> Self {
        Self {
            data_dir,
            db: Mutex::new(None),
            db_error: Mutex::new(None),
            watchers: Mutex::new(HashMap::new()),
            index: Arc::new(crate::jobs::IndexService::new()),
            pdf_cache: crate::protocol::cache::DocCache::new(),
        }
    }

    pub fn install_db(&self, db: Db) {
        if let Ok(mut slot) = self.db.lock() {
            *slot = Some(Arc::new(db));
        }
    }

    pub fn set_db_error(&self, message: String) {
        if let Ok(mut slot) = self.db_error.lock() {
            *slot = Some(message);
        }
    }

    pub fn keep_watcher(&self, root_id: i64, watcher: RootWatch) {
        // Drop (and potentially join) the replaced watcher outside the map lock.
        let previous = self
            .watchers
            .lock()
            .ok()
            .and_then(|mut map| map.insert(root_id, watcher));
        drop(previous);
    }

    pub fn drop_watcher(&self, root_id: i64) {
        let watcher = self
            .watchers
            .lock()
            .ok()
            .and_then(|mut map| map.remove(&root_id));
        drop(watcher);
    }

    pub fn db_error(&self) -> Option<String> {
        self.db_error.lock().ok().and_then(|guard| guard.clone())
    }

    pub fn db(&self) -> Result<Arc<Db>, ApiError> {
        let started = Instant::now();
        let handle = self
            .db
            .lock()
            .map_err(|_| ApiError::new(ApiErrorCode::Internal, "状态锁已中毒", true))?
            .clone();
        tracing::debug!(wait_us = started.elapsed().as_micros() as u64, "db.handle");
        handle.ok_or_else(|| {
            ApiError::new(ApiErrorCode::Db, "数据库错误", true).with_detail(format!(
                "数据目录 {} :: {}",
                self.data_dir.display(),
                self.db_error()
                    .unwrap_or_else(|| "数据库尚未初始化".to_string())
            ))
        })
    }

    pub fn with_db<T>(&self, f: impl FnOnce(&Db) -> Result<T, ApiError>) -> Result<T, ApiError> {
        let db = self.db()?;
        f(&db)
    }

    pub async fn run_db<T: Send + 'static>(
        &self,
        f: impl FnOnce(&Db) -> Result<T, ApiError> + Send + 'static,
    ) -> Result<T, ApiError> {
        let db = self.db()?;
        tauri::async_runtime::spawn_blocking(move || f(&db))
            .await
            .map_err(|e| ApiError::internal(format!("数据库线程异常: {e}")))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn db_failure_stays_visible_to_the_frontend() {
        let state = AppState::new(std::env::temp_dir());
        state.set_db_error("failed migration".into());
        let error = state.with_db(|_| Ok(())).unwrap_err();
        assert_eq!(error.code, ApiErrorCode::Db);
        assert!(error.detail.unwrap().contains("failed migration"));
    }
}
