//! Resolve aliases before acquiring a root lock or write transaction. Verify
//! the root paths again in the transaction so competing adds cannot overlap.
use crate::contracts::dto::LibraryRootDto;
use crate::db::repo::{DocumentRepo, LibraryRootRepo, SqlRepos};
use crate::db::{io_err, Db};
use crate::error::{ApiError, ApiErrorCode};
use rusqlite::Connection;
use std::collections::HashMap;

fn normalized(path: &str) -> String {
    let plain = path.replace('\\', "/");
    #[cfg(windows)]
    {
        if let Some(network) = plain.strip_prefix("//?/UNC/") {
            return format!("//{network}");
        }
        if let Some(drive) = plain.strip_prefix("//?/") {
            if drive.as_bytes().get(1) == Some(&b':') {
                return drive.to_owned();
            }
        }
    }
    plain
}

fn canonical(path: &str) -> std::io::Result<String> {
    #[cfg(windows)]
    let path = path.replace('/', "\\");
    std::fs::canonicalize(path).map(|p| normalized(&p.to_string_lossy()))
}

fn key(path: &str) -> String {
    let path = path.trim_end_matches('/');
    #[cfg(windows)]
    return path.to_lowercase();
    #[cfg(not(windows))]
    path.to_owned()
}

fn nested(child: &str, parent: &str) -> bool {
    child
        .strip_prefix(parent)
        .is_some_and(|tail| tail.starts_with('/'))
}

pub(crate) struct RootPlan {
    candidate: String,
    observed: HashMap<i64, String>,
    same: Option<i64>,
}

impl RootPlan {
    pub fn prepare(db: &Db, path: &str, replace: Option<i64>) -> Result<Self, ApiError> {
        let candidate = canonical(path).map_err(|e| io_err("无法核实文献库目录", e))?;
        let incoming = key(&candidate);
        let roots = db.with_read(|c| LibraryRootRepo::list(&SqlRepos, c))?;
        let mut observed = HashMap::new();
        let mut same = None;
        let mut overlaps = false;
        for root in roots {
            // An offline root still reserves its recorded path. Its absence
            // must not cause existing user records to be discarded.
            let current = key(&canonical(&root.path).unwrap_or_else(|_| normalized(&root.path)));
            if current == incoming && replace.is_none_or(|id| id == root.id) {
                same = Some(root.id);
            } else if current == incoming
                || nested(&current, &incoming)
                || nested(&incoming, &current)
            {
                overlaps = true;
            }
            observed.insert(root.id, root.path);
        }
        if overlaps && same.is_none() {
            return Err(ApiError::new(
                ApiErrorCode::InvalidArg,
                "文献库目录重叠。请选择与现有文献库互不包含的文件夹。",
                false,
            ));
        }
        Ok(Self {
            candidate,
            observed,
            same,
        })
    }

    fn verify(&self, tx: &Connection) -> Result<(), ApiError> {
        let roots = LibraryRootRepo::list(&SqlRepos, tx)?;
        if roots.len() != self.observed.len()
            || roots
                .iter()
                .any(|r| self.observed.get(&r.id) != Some(&r.path))
        {
            return Err(ApiError::new(
                ApiErrorCode::Busy,
                "文献库已发生变化，请重试",
                true,
            ));
        }
        Ok(())
    }

    pub fn add(&self, db: &Db, display: &str) -> Result<LibraryRootDto, ApiError> {
        db.transaction(|tx| {
            self.verify(tx)?;
            if let Some(id) = self.same {
                return LibraryRootRepo::get(&SqlRepos, tx, id);
            }
            SqlRepos.add(tx, &self.candidate, display)
        })
    }

    pub fn replace(&self, db: &Db, id: i64) -> Result<(LibraryRootDto, bool), ApiError> {
        db.transaction(|tx| {
            self.verify(tx)?;
            if self.same == Some(id) {
                return Ok((LibraryRootRepo::get(&SqlRepos, tx, id)?, false));
            }
            SqlRepos.purge_documents_of_root(tx, id)?;
            Ok((SqlRepos.replace_path(tx, id, &self.candidate)?, true))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn path_boundaries_do_not_confuse_siblings_or_volume_roots() {
        assert!(nested("c:/books", &key("c:/")));
        assert!(nested("/books", &key("/")));
        assert!(!nested("c:/bookshelf", "c:/books"));
        assert!(!nested("c:/books", "d:"));
        #[cfg(windows)]
        {
            assert_eq!(key(&normalized(r"\\?\D:\Papers\")), "d:/papers");
            assert_eq!(
                key(&normalized(r"\\?\UNC\Host\Share\Books\")),
                "//host/share/books"
            );
        }
    }
}
