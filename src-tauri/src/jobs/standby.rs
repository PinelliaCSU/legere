//! A second process observes committed queue counts without consuming the
//! owner's events. PRAGMA data_version is comparable only on one connection.
use std::time::Duration;

use rusqlite::{Connection, OpenFlags};

use super::{store, IndexEvents};
use crate::{
    contracts::dto::{IndexStatusDto, IndexWorkerOwner},
    db::{db_err, Db},
    error::ApiError,
};

#[derive(Default)]
pub(super) struct Observer {
    reader: Option<Connection>,
    version: Option<i64>,
    previous: Option<IndexStatusDto>,
}

impl Observer {
    pub(super) fn poll(&mut self, db: &Db, app: &dyn IndexEvents) -> Result<(), ApiError> {
        // Reuse a connection only after a successful read. A replacement
        // connection has its own version counter, even on the same file.
        let reader = match self.reader.take() {
            Some(c) => c,
            None => {
                let c = Connection::open_with_flags(db.path(), OpenFlags::SQLITE_OPEN_READ_ONLY)
                    .map_err(|e| db_err("打开索引进度只读连接失败", e))?;
                c.busy_timeout(Duration::ZERO)
                    .map_err(|e| db_err("设置索引进度只读连接失败", e))?;
                self.version = None;
                c
            }
        };
        let version = reader
            .query_row("PRAGMA data_version", [], |r| r.get(0))
            .map_err(|e| db_err("检查索引进度是否变化失败", e))?;
        if self.version != Some(version) {
            let status = store::status(&reader, IndexWorkerOwner::External, false, false, None)?;
            self.version = Some(version);
            if self.previous.as_ref() != Some(&status) {
                self.previous = Some(status.clone());
                app.progress(status);
            }
        }
        self.reader = Some(reader);
        Ok(())
    }
}
