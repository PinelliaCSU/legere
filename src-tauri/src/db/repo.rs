// 文献库、文献、设置、书签和进度的 SQLite 仓储。事务边界见 docs/05 §10。
// 约定：读方法收 &Connection，写方法收 &mut Connection 并由调用方控制事务边界；
// trait 实现自己不开事务（保证「删 FTS + 删 page_text + 删 documents」同事务）。
//
// 每页在拥有代次的事务内同时写入正文与 FTS。删除由 page_text_cleanup
// 触发器在行号消失前同步删除 FTS，包括文档、库根和旧代次的级联清理。

use rusqlite::{params, Connection, OptionalExtension};

use super::{db_err, now_utc};
use crate::contracts::dto::{
    DocumentDto, LibraryRootDto, MetaState, PageDto, ReadingHistoryItem, TextState,
};
use crate::error::{ApiError, ApiErrorCode};

pub trait LibraryRootRepo {
    fn list(&self, conn: &Connection) -> Result<Vec<LibraryRootDto>, ApiError>;
    fn add(
        &self,
        conn: &Connection,
        path: &str,
        display_name: &str,
    ) -> Result<LibraryRootDto, ApiError>;
    fn remove(&self, conn: &Connection, id: i64) -> Result<(), ApiError>;
    /// 按 id 读一个库根（更改/替换之后要把最新值回给前端）。
    fn get(&self, conn: &Connection, id: i64) -> Result<LibraryRootDto, ApiError>;
    /// 更新文献库显示名（docs/05 §3.2）。
    fn rename(
        &self,
        conn: &Connection,
        id: i64,
        display_name: &str,
    ) -> Result<LibraryRootDto, ApiError>;
    /// 将库根指向另一个文件夹（docs/05 §3.2）。
    /// 只改 path 与 last_scanned_at，**不动 documents**——旧文档的清理由
    /// DocumentRepo::purge_documents_of_root 在同一事务里显式完成。
    fn replace_path(
        &self,
        conn: &Connection,
        id: i64,
        path: &str,
    ) -> Result<LibraryRootDto, ApiError>;
}

/// 扫描比对所需的最小事实集（不携带正文，避免大对象进出）。
#[derive(Debug, Clone)]
pub struct DocFact {
    pub id: i64,
    pub rel_path: String,
    pub rel_path_key: String,
    pub abs_path: String,
    pub size_bytes: i64,
    pub mtime_ms: i64,
    pub deleted_at: Option<String>,
    pub file_identity: Option<String>,
}

pub trait DocumentRepo {
    fn list_recent(&self, conn: &Connection, limit: i64) -> Result<Vec<DocumentDto>, ApiError>;
    fn reading_history(
        &self,
        conn: &Connection,
        current_id: i64,
    ) -> Result<Vec<ReadingHistoryItem>, ApiError>;
    fn list_page(
        &self,
        conn: &Connection,
        offset: i64,
        limit: i64,
    ) -> Result<PageDto<DocumentDto>, ApiError>;
    fn insert_found(&self, conn: &Connection, new: NewDocument<'_>) -> Result<i64, ApiError>;
    fn find_by_abs_path_key(
        &self,
        conn: &Connection,
        abs_path_key: &str,
    ) -> Result<Option<i64>, ApiError>;
    fn soft_delete(&self, conn: &Connection, id: i64) -> Result<(), ApiError>;

    // —— M04 扫描所需 ——
    /// 基本列表接口。带库根、目录和索引状态的查询统一走 catalog::list。
    fn list_filtered(
        &self,
        conn: &Connection,
        text: Option<&str>,
        sort: &str,
        order: &str,
        offset: i64,
        limit: i64,
    ) -> Result<PageDto<DocumentDto>, ApiError>;

    fn facts_by_root(&self, conn: &Connection, root_id: i64) -> Result<Vec<DocFact>, ApiError>;
    fn update_facts(
        &self,
        conn: &Connection,
        id: i64,
        size_bytes: i64,
        mtime_ms: i64,
    ) -> Result<(), ApiError>;
    fn revive(&self, conn: &Connection, id: i64) -> Result<(), ApiError>;
    fn touch_opened(&self, conn: &Connection, id: i64) -> Result<(), ApiError>;
    fn get_detail(
        &self,
        conn: &Connection,
        id: i64,
    ) -> Result<crate::contracts::dto::DocumentDetailDto, ApiError>;
    fn abs_path_of(
        &self,
        conn: &Connection,
        id: i64,
    ) -> Result<(String, Option<i64>, String, i64), ApiError>;
    fn delete_record(&self, conn: &Connection, id: i64) -> Result<(), ApiError>;
    /// 删除某库根下的全部文档记录，返回删除条数（替换文献库时用，R23）。
    ///
    /// 文献移除时，级联删除和触发器会同步处理索引与所有关联行。
    fn purge_documents_of_root(&self, conn: &Connection, root_id: i64) -> Result<usize, ApiError>;
    /// 某库根下的文档 id 列表（软删除的也算：它们占着 rel_path_key 的唯一约束）。
    fn ids_of_root(&self, conn: &Connection, root_id: i64) -> Result<Vec<i64>, ApiError>;
}

pub trait SettingsRepo {
    fn get_all(
        &self,
        conn: &Connection,
    ) -> Result<std::collections::BTreeMap<String, String>, ApiError>;
    fn set(&self, conn: &Connection, key: &str, value: &str) -> Result<(), ApiError>;
}

pub struct NewDocument<'a> {
    pub library_root_id: i64,
    pub rel_path: &'a str,
    pub abs_path: &'a str,
    pub file_name: &'a str,
    pub size_bytes: i64,
    pub mtime_ms: i64,
}

pub struct SqlRepos;

// 路径唯一性只认 *_key 列（契约 R17）：Windows 大小写不敏感，直接比对原路径会重复入库。
pub fn path_key(raw: &str) -> String {
    raw.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

impl LibraryRootRepo for SqlRepos {
    fn list(&self, conn: &Connection) -> Result<Vec<LibraryRootDto>, ApiError> {
        let mut stmt = conn
            .prepare(
                "SELECT id, path, display_name, enabled, created_at, last_scanned_at \
                 FROM library_roots ORDER BY id",
            )
            .map_err(|e| db_err("准备 library_roots 查询失败", e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok(LibraryRootDto {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    display_name: row.get(2)?,
                    enabled: row.get::<_, i64>(3)? != 0,
                    created_at: row.get(4)?,
                    last_scanned_at: row.get(5)?,
                })
            })
            .map_err(|e| db_err("执行 library_roots 查询失败", e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("读取 library_roots 失败", e))
    }

    fn add(
        &self,
        conn: &Connection,
        path: &str,
        display_name: &str,
    ) -> Result<LibraryRootDto, ApiError> {
        let id: i64 = conn
            .query_row(
                "INSERT INTO library_roots (id, path, display_name, enabled, created_at)
             SELECT last_id+1, ?1, ?2, 1, ?3 FROM record_sequences WHERE kind='root'
             RETURNING id",
                params![path, display_name, now_utc()],
                |row| row.get(0),
            )
            .map_err(|e| db_err("插入 library_root 失败", e))?;
        LibraryRootRepo::list(self, conn)?
            .into_iter()
            .find(|r| r.id == id)
            .ok_or_else(|| ApiError::new(ApiErrorCode::Internal, "插入后读不到 library_root", true))
    }

    fn remove(&self, conn: &Connection, id: i64) -> Result<(), ApiError> {
        let affected = conn
            .execute("DELETE FROM library_roots WHERE id = ?1", params![id])
            .map_err(|e| db_err("删除 library_root 失败", e))?;
        if affected == 0 {
            return Err(ApiError::new(
                ApiErrorCode::NotFound,
                "找不到该文献库",
                false,
            ));
        }
        Ok(())
    }

    fn get(&self, conn: &Connection, id: i64) -> Result<LibraryRootDto, ApiError> {
        LibraryRootRepo::list(self, conn)?
            .into_iter()
            .find(|r| r.id == id)
            .ok_or_else(|| ApiError::new(ApiErrorCode::NotFound, "找不到该文献库", false))
    }

    fn rename(
        &self,
        conn: &Connection,
        id: i64,
        display_name: &str,
    ) -> Result<LibraryRootDto, ApiError> {
        let name = display_name.trim();
        if name.is_empty() {
            return Err(ApiError::new(ApiErrorCode::InvalidArg, "参数不合法", false)
                .with_detail("文献库名称不能为空"));
        }
        let affected = conn
            .execute(
                "UPDATE library_roots SET display_name = ?1 WHERE id = ?2",
                params![name, id],
            )
            .map_err(|e| db_err("更新 library_root 名称失败", e))?;
        if affected == 0 {
            return Err(ApiError::new(
                ApiErrorCode::NotFound,
                "找不到该文献库",
                false,
            ));
        }
        LibraryRootRepo::get(self, conn, id)
    }

    fn replace_path(
        &self,
        conn: &Connection,
        id: i64,
        path: &str,
    ) -> Result<LibraryRootDto, ApiError> {
        // 先确认要替换的库根存在，避免后续 UPDATE 只是「影响 0 行」。
        let _ = LibraryRootRepo::get(self, conn, id)?;
        // path 上有 UNIQUE 约束：前置检查能给出可读的错误，而不是把 E_DB 抛给前端。
        let conflict: Option<i64> = conn
            .query_row(
                "SELECT id FROM library_roots WHERE path = ?1 AND id <> ?2",
                params![path, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("检查库根路径冲突失败", e))?;
        if conflict.is_some() {
            return Err(ApiError::new(ApiErrorCode::InvalidArg, "参数不合法", false)
                .with_detail(format!("该文件夹已经是另一个文献库：{path}")));
        }
        conn.execute(
            "UPDATE library_roots SET path = ?1, last_scanned_at = NULL WHERE id = ?2",
            params![path, id],
        )
        .map_err(|e| db_err("替换 library_root 路径失败", e))?;
        LibraryRootRepo::get(self, conn, id)
    }
}

impl DocumentRepo for SqlRepos {
    fn reading_history(
        &self,
        conn: &Connection,
        current_id: i64,
    ) -> Result<Vec<ReadingHistoryItem>, ApiError> {
        // 旧版打开时间只有秒，进度时间带毫秒。按时间值排序能正确比较两种格式。
        let mut stmt = conn
            .prepare(
                "SELECT id, file_name, pdf_title FROM documents
             WHERE last_opened_at IS NOT NULL AND deleted_at IS NULL AND id <> ?1
             ORDER BY julianday(CASE WHEN last_opened_at GLOB '????-??-??*' THEN last_opened_at END)
                      DESC, id DESC LIMIT 5",
            )
            .map_err(|e| db_err("准备阅读历史查询失败", e))?;
        let rows = stmt
            .query_map([current_id], |row| {
                Ok(ReadingHistoryItem {
                    id: row.get(0)?,
                    file_name: row.get(1)?,
                    pdf_title: row.get(2)?,
                })
            })
            .map_err(|e| db_err("查询阅读历史失败", e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("读取阅读历史失败", e))
    }

    fn list_recent(&self, conn: &Connection, limit: i64) -> Result<Vec<DocumentDto>, ApiError> {
        super::catalog::recent(conn, limit)
    }

    fn list_page(
        &self,
        conn: &Connection,
        offset: i64,
        limit: i64,
    ) -> Result<PageDto<DocumentDto>, ApiError> {
        self.list_filtered(conn, None, "recent", "desc", offset, limit)
    }

    fn insert_found(&self, conn: &Connection, new: NewDocument<'_>) -> Result<i64, ApiError> {
        let now = now_utc();
        conn.prepare_cached(
            "INSERT INTO documents (id, library_root_id, rel_path, rel_path_key, abs_path, abs_path_key, \
                                   file_name, size_bytes, mtime_ms, created_at, updated_at) \
             SELECT last_id+1+(reserved_resume_id IS (last_id+1)),?1,?2,?3,?4,?5,?6,?7,?8,?9,?9
               FROM document_sequence RETURNING id",
        ).and_then(|mut stmt| stmt.query_row(params![
                new.library_root_id,
                new.rel_path,
                path_key(new.rel_path),
                new.abs_path,
                path_key(new.abs_path),
                new.file_name,
                new.size_bytes,
                new.mtime_ms,
                now
            ], |row| row.get(0)))
        .map_err(|e| db_err("插入 document 失败", e))
    }

    fn find_by_abs_path_key(
        &self,
        conn: &Connection,
        abs_path_key: &str,
    ) -> Result<Option<i64>, ApiError> {
        let mut stmt = conn
            .prepare("SELECT id FROM documents WHERE abs_path_key = ?1 AND deleted_at IS NULL")
            .map_err(|e| db_err("准备路径查询失败", e))?;
        let mut rows = stmt
            .query_map(params![abs_path_key], |row| row.get::<_, i64>(0))
            .map_err(|e| db_err("执行路径查询失败", e))?;
        match rows.next() {
            Some(Ok(id)) => Ok(Some(id)),
            Some(Err(e)) => Err(db_err("读取路径查询结果失败", e)),
            None => Ok(None),
        }
    }

    fn soft_delete(&self, conn: &Connection, id: i64) -> Result<(), ApiError> {
        let now = now_utc();
        let affected = conn
            .execute(
                "UPDATE documents SET deleted_at=?1, updated_at=?1, source_rev=source_rev+1,
                    active_gen=NULL, text_state='pending' WHERE id=?2 AND deleted_at IS NULL",
                params![now, id],
            )
            .map_err(|e| db_err("软删除 document 失败", e))?;
        if affected == 0 {
            return Err(ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false));
        }
        Ok(())
    }
    fn list_filtered(
        &self,
        conn: &Connection,
        text: Option<&str>,
        sort: &str,
        order: &str,
        offset: i64,
        limit: i64,
    ) -> Result<PageDto<DocumentDto>, ApiError> {
        use crate::contracts::dto::{DocumentQuery, DocumentSort, SortOrder};
        super::catalog::list(
            conn,
            &DocumentQuery {
                text: text.map(str::to_owned),
                root_ids: None,
                file_type: None,
                text_states: None,
                folder: None,
                sort: match sort {
                    "name" => DocumentSort::Name,
                    "size" => DocumentSort::Size,
                    "added" => DocumentSort::Added,
                    _ => DocumentSort::Recent,
                },
                order: if order.eq_ignore_ascii_case("asc") {
                    SortOrder::Asc
                } else {
                    SortOrder::Desc
                },
                offset,
                limit,
            },
        )
    }

    fn facts_by_root(&self, conn: &Connection, root_id: i64) -> Result<Vec<DocFact>, ApiError> {
        let mut stmt = conn
            .prepare(
                "SELECT id, rel_path, rel_path_key, abs_path, size_bytes, mtime_ms, deleted_at, file_identity \
                 FROM documents WHERE library_root_id = ?1",
            )
            .map_err(|e| db_err("准备 facts 查询失败", e))?;
        let rows = stmt
            .query_map(params![root_id], |row| {
                Ok(DocFact {
                    id: row.get(0)?,
                    rel_path: row.get(1)?,
                    rel_path_key: row.get(2)?,
                    abs_path: row.get(3)?,
                    size_bytes: row.get(4)?,
                    mtime_ms: row.get(5)?,
                    deleted_at: row.get(6)?,
                    file_identity: row.get(7)?,
                })
            })
            .map_err(|e| db_err("执行 facts 查询失败", e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("读取 facts 失败", e))
    }

    fn update_facts(
        &self,
        conn: &Connection,
        id: i64,
        size_bytes: i64,
        mtime_ms: i64,
    ) -> Result<(), ApiError> {
        // 撤销和失效由 revoke_source 触发器在同一条语句内完成，无需在扫描时遍历旧页。
        conn.execute(
            "UPDATE documents SET size_bytes=?1, mtime_ms=?2, source_rev=source_rev+1,
                    active_gen=NULL, file_identity=NULL, text_state='pending', meta_state='pending',
                    page_count=NULL, pdf_title=NULL, pdf_author=NULL, pdf_subject=NULL,
                    pdf_keywords=NULL, pdf_producer=NULL, pdf_creator=NULL, pdf_creation_date=NULL,
                    index_error_code=NULL, index_error_msg=NULL, updated_at=?3 WHERE id=?4",
            params![size_bytes, mtime_ms, super::now_utc(), id],
        )
        .map_err(|e| db_err("更新文档事实失败", e))?;
        Ok(())
    }

    fn revive(&self, conn: &Connection, id: i64) -> Result<(), ApiError> {
        conn.execute(
            "UPDATE documents SET deleted_at=NULL, updated_at=?1, source_rev=source_rev+1,
                active_gen=NULL, text_state='pending', meta_state='pending'
             WHERE id=?2 AND deleted_at IS NOT NULL",
            params![super::now_utc(), id],
        )
        .map_err(|e| db_err("复活文档失败", e))?;
        Ok(())
    }

    fn touch_opened(&self, conn: &Connection, id: i64) -> Result<(), ApiError> {
        let affected = conn
            .execute(
                "UPDATE documents SET last_opened_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                 WHERE id = ?1 AND deleted_at IS NULL",
                [id],
            )
            .map_err(|e| db_err("更新最近打开时间失败", e))?;
        if affected == 0 {
            return Err(ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false));
        }
        Ok(())
    }

    fn get_detail(
        &self,
        conn: &Connection,
        id: i64,
    ) -> Result<crate::contracts::dto::DocumentDetailDto, ApiError> {
        use crate::contracts::dto::{BookmarkDto, DocumentDetailDto, ProgressDto, ReadMode};

        let mut stmt = conn
            .prepare(
                "SELECT d.id, d.library_root_id, d.file_name, d.rel_path, d.size_bytes, d.mtime_ms, \
                        d.page_count, d.pdf_title, d.pdf_author, d.meta_state, d.text_state, \
                        d.last_opened_at, d.abs_path, d.pdf_subject, d.pdf_keywords, d.pdf_producer, \
                        d.pdf_creator, d.pdf_creation_date, d.index_error_code, d.index_error_msg, \
                        p.document_id, p.page_no, p.scroll_ratio, p.zoom, p.mode, p.updated_at \
                 FROM documents d LEFT JOIN reading_progress p ON p.document_id = d.id \
                 WHERE d.id = ?1",
            )
            .map_err(|e| db_err("准备文档详情查询失败", e))?;

        let mut detail = stmt
            .query_row(params![id], |row| {
                let progress: Option<ProgressDto> = match row.get::<_, Option<i64>>(20)? {
                    Some(_) => Some(ProgressDto {
                        document_id: id,
                        page_no: row.get(21)?,
                        scroll_ratio: row.get(22)?,
                        zoom: row.get(23)?,
                        mode: match row.get::<_, String>(24)?.as_str() {
                            "single" => ReadMode::Single,
                            _ => ReadMode::Continuous,
                        },
                        updated_at: row.get(25)?,
                    }),
                    None => None,
                };
                Ok(DocumentDetailDto {
                    id,
                    library_root_id: row.get(1)?,
                    file_name: row.get(2)?,
                    rel_path: row.get(3)?,
                    size_bytes: row.get(4)?,
                    mtime_ms: row.get(5)?,
                    page_count: row.get(6)?,
                    pdf_title: row.get(7)?,
                    pdf_author: row.get(8)?,
                    meta_state: parse_meta_state(row.get::<_, String>(9)?),
                    text_state: parse_text_state(row.get::<_, String>(10)?),
                    last_opened_at: row.get(11)?,
                    has_progress: progress.is_some(),
                    progress_page: progress.as_ref().map(|p| p.page_no),
                    abs_path: row.get(12)?,
                    pdf_subject: row.get(13)?,
                    pdf_keywords: row.get(14)?,
                    pdf_producer: row.get(15)?,
                    pdf_creator: row.get(16)?,
                    pdf_creation_date: row.get(17)?,
                    index_error_code: row.get(18)?,
                    index_error_msg: row.get(19)?,
                    bookmarks: Vec::<BookmarkDto>::new(),
                    progress,
                })
            })
            .map_err(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => {
                    ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false)
                }
                other => db_err("读取文档详情失败", other),
            })?;

        // 书签单独查，避免主查询过于复杂。
        let mut bs = conn
            .prepare(
                "SELECT id, document_id, page_no, title, note, color, created_at, updated_at \
                 FROM bookmarks WHERE document_id = ?1 ORDER BY page_no ASC, created_at ASC",
            )
            .map_err(|e| db_err("准备书签查询失败", e))?;
        let bookmarks = bs
            .query_map(params![id], |row| {
                Ok(BookmarkDto {
                    id: row.get(0)?,
                    document_id: row.get(1)?,
                    page_no: row.get(2)?,
                    title: row.get(3)?,
                    note: row.get(4)?,
                    color: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                })
            })
            .map_err(|e| db_err("执行书签查询失败", e))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("读书签失败", e))?;
        detail.bookmarks = bookmarks;
        Ok(detail)
    }

    fn abs_path_of(
        &self,
        conn: &Connection,
        id: i64,
    ) -> Result<(String, Option<i64>, String, i64), ApiError> {
        conn.query_row(
            "SELECT abs_path, page_count, file_name, mtime_ms FROM documents WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .map_err(|e| match e {
            rusqlite::Error::QueryReturnedNoRows => ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false),
            other => db_err("读取文档路径失败", other),
        })
    }

    fn delete_record(&self, conn: &Connection, id: i64) -> Result<(), ApiError> {
        // 级联到 page_text 时，BEFORE DELETE 触发器首先删除对应的 FTS 行。
        let affected = conn
            .execute("DELETE FROM documents WHERE id = ?1", params![id])
            .map_err(|e| db_err("删除文档记录失败", e))?;
        if affected == 0 {
            return Err(ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false));
        }
        Ok(())
    }

    fn ids_of_root(&self, conn: &Connection, root_id: i64) -> Result<Vec<i64>, ApiError> {
        let mut stmt = conn
            .prepare("SELECT id FROM documents WHERE library_root_id = ?1 ORDER BY id")
            .map_err(|e| db_err("准备库根文档查询失败", e))?;
        let rows = stmt
            .query_map(params![root_id], |row| row.get::<_, i64>(0))
            .map_err(|e| db_err("执行库根文档查询失败", e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("读取库根文档失败", e))
    }

    fn purge_documents_of_root(&self, conn: &Connection, root_id: i64) -> Result<usize, ApiError> {
        conn.execute("DELETE FROM documents WHERE library_root_id=?1", [root_id])
            .map_err(|e| db_err("清理旧文献库失败", e))
    }
}

impl SettingsRepo for SqlRepos {
    fn get_all(
        &self,
        conn: &Connection,
    ) -> Result<std::collections::BTreeMap<String, String>, ApiError> {
        let mut stmt = conn
            .prepare("SELECT key, value FROM app_settings")
            .map_err(|e| db_err("准备 settings 查询失败", e))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| db_err("执行 settings 查询失败", e))?;
        let mut out = std::collections::BTreeMap::new();
        for item in rows {
            let (k, v) = item.map_err(|e| db_err("读取 settings 失败", e))?;
            out.insert(k, v);
        }
        Ok(out)
    }

    fn set(&self, conn: &Connection, key: &str, value: &str) -> Result<(), ApiError> {
        conn.execute(
            "INSERT INTO app_settings (key, value, updated_at) VALUES (?1, ?2, ?3) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![key, value, now_utc()],
        )
        .map_err(|e| db_err("写入 setting 失败", e))?;
        Ok(())
    }
}

pub fn set_file_identity(conn: &Connection, id: i64, identity: &str) -> Result<(), ApiError> {
    let changed = conn
        .prepare_cached("UPDATE documents SET file_identity=?1 WHERE id=?2 AND deleted_at IS NULL")
        .and_then(|mut stmt| stmt.execute(params![identity, id]))
        .map_err(|e| db_err("记录文件身份失败", e))?;
    if changed != 1 {
        return Err(ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false));
    }
    Ok(())
}

/// Caller holds the transaction and has checked this generation's owner.
pub(crate) fn insert_index_page(
    conn: &Connection,
    document_id: i64,
    generation: i64,
    page_no: i64,
    raw_text: &str,
    char_count: i64,
    seg_text: &str,
) -> Result<i64, ApiError> {
    conn.prepare_cached(
        "INSERT INTO page_text(document_id,generation,page_no,raw_text,char_count)
         VALUES(?1,?2,?3,?4,?5)",
    )
    .and_then(|mut stmt| {
        stmt.execute(params![
            document_id,
            generation,
            page_no,
            raw_text,
            char_count
        ])
    })
    .map_err(|e| db_err("插入 page_text 失败", e))?;
    let id = conn.last_insert_rowid();
    conn.prepare_cached("INSERT INTO page_fts(rowid,seg_text) VALUES(?1,?2)")
        .and_then(|mut stmt| stmt.execute(params![id, seg_text]))
        .map_err(|e| db_err("插入 page_fts 失败", e))?;
    Ok(id)
}

/// Synthetic fixture helper. Production always publishes a complete generation.
#[cfg(test)]
pub fn insert_page_with_fts(
    conn: &Connection,
    document_id: i64,
    page_no: i64,
    raw_text: &str,
    seg_text: &str,
) -> Result<i64, ApiError> {
    conn.execute(
        "INSERT INTO index_generations(document_id,source_rev,state)
         SELECT id,source_rev,'published' FROM documents WHERE id=?1 AND active_gen IS NULL",
        [document_id],
    )
    .map_err(|e| db_err("写入测试代次失败", e))?;
    let generation = conn
        .query_row(
            "SELECT generation FROM index_generations WHERE document_id=?1 AND state='published'",
            [document_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| db_err("查找测试代次失败", e))?;
    let id = insert_index_page(
        conn,
        document_id,
        generation,
        page_no,
        raw_text,
        raw_text.chars().count() as i64,
        seg_text,
    )?;
    conn.execute(
        "UPDATE index_generations SET processed_pages=MAX(processed_pages,?1),
          total_pages=MAX(COALESCE(total_pages,0),?1),indexed_pages=indexed_pages+1 WHERE generation=?2",
        params![page_no,generation],
    ).map_err(|e| db_err("更新测试代次失败",e))?;
    conn.execute(
        "UPDATE documents SET active_gen=?1,text_state='indexed' WHERE id=?2",
        params![generation, document_id],
    )
    .map_err(|e| db_err("发布测试代次失败", e))?;
    Ok(id)
}

#[cfg(test)]
pub fn delete_document_index(conn: &Connection, document_id: i64) -> Result<usize, ApiError> {
    conn.execute(
        "UPDATE documents SET active_gen=NULL,text_state='pending' WHERE id=?1",
        [document_id],
    )
    .map_err(|e| db_err("重置测试代次失败", e))?;
    let removed = conn
        .execute("DELETE FROM page_text WHERE document_id=?1", [document_id])
        .map_err(|e| db_err("清空测试索引失败", e))?;
    conn.execute(
        "DELETE FROM index_generations WHERE document_id=?1",
        [document_id],
    )
    .map_err(|e| db_err("清空测试代次失败", e))?;
    Ok(removed)
}

fn parse_meta_state(raw: String) -> MetaState {
    match raw.as_str() {
        "ok" => MetaState::Ok,
        "failed" => MetaState::Failed,
        _ => MetaState::Pending,
    }
}

fn parse_text_state(raw: String) -> TextState {
    match raw.as_str() {
        "indexing" => TextState::Indexing,
        "indexed" => TextState::Indexed,
        "no_text" => TextState::NoText,
        "failed" => TextState::Failed,
        _ => TextState::Pending,
    }
}

pub trait BookmarkRepo {
    fn list(
        &self,
        conn: &Connection,
        document_id: i64,
    ) -> Result<Vec<crate::contracts::dto::BookmarkDto>, ApiError>;
    fn create(
        &self,
        conn: &Connection,
        document_id: i64,
        page_no: i64,
        title: &str,
        note: Option<&str>,
        color: Option<&str>,
    ) -> Result<crate::contracts::dto::BookmarkDto, ApiError>;
    fn update(
        &self,
        conn: &Connection,
        id: i64,
        title: Option<&str>,
        note: Option<&str>,
        color: Option<&str>,
    ) -> Result<crate::contracts::dto::BookmarkDto, ApiError>;
    fn delete(&self, conn: &Connection, id: i64) -> Result<(), ApiError>;
}

pub trait ProgressRepo {
    fn get(
        &self,
        conn: &Connection,
        document_id: i64,
    ) -> Result<Option<crate::contracts::dto::ProgressDto>, ApiError>;
    fn upsert(
        &self,
        conn: &Connection,
        p: &crate::contracts::dto::ProgressDto,
    ) -> Result<(), ApiError>;
}

impl BookmarkRepo for SqlRepos {
    fn list(
        &self,
        conn: &Connection,
        document_id: i64,
    ) -> Result<Vec<crate::contracts::dto::BookmarkDto>, ApiError> {
        use crate::contracts::dto::BookmarkDto;
        let mut stmt = conn
            .prepare(
                "SELECT id, document_id, page_no, title, note, color, created_at, updated_at \
                 FROM bookmarks WHERE document_id = ?1 ORDER BY page_no ASC, created_at ASC",
            )
            .map_err(|e| db_err("准备书签列表失败", e))?;
        let rows = stmt
            .query_map(params![document_id], |row| {
                Ok(BookmarkDto {
                    id: row.get(0)?,
                    document_id: row.get(1)?,
                    page_no: row.get(2)?,
                    title: row.get(3)?,
                    note: row.get(4)?,
                    color: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                })
            })
            .map_err(|e| db_err("执行书签列表失败", e))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| db_err("读书签失败", e))
    }

    fn create(
        &self,
        conn: &Connection,
        document_id: i64,
        page_no: i64,
        title: &str,
        note: Option<&str>,
        color: Option<&str>,
    ) -> Result<crate::contracts::dto::BookmarkDto, ApiError> {
        if page_no < 1 {
            return Err(ApiError::new(ApiErrorCode::InvalidArg, "参数不合法", false)
                .with_detail("pageNo 必须 >= 1"));
        }
        let now = now_utc();
        let id: i64 = conn.query_row(
            "INSERT INTO bookmarks (id, document_id, page_no, title, note, color, created_at, updated_at)
             SELECT last_id+1, ?1, ?2, ?3, ?4, ?5, ?6, ?6 FROM record_sequences WHERE kind='bookmark'
             RETURNING id",
            params![document_id, page_no, title, note, color, now],
            |row| row.get(0),
        )
        .map_err(|e| db_err("插入书签失败", e))?;
        BookmarkRepo::list(self, conn, document_id)?
            .into_iter()
            .find(|b| b.id == id)
            .ok_or_else(|| ApiError::new(ApiErrorCode::Internal, "插入后读不到书签", true))
    }

    fn update(
        &self,
        conn: &Connection,
        id: i64,
        title: Option<&str>,
        note: Option<&str>,
        color: Option<&str>,
    ) -> Result<crate::contracts::dto::BookmarkDto, ApiError> {
        // 语义：未提供 = 不改，提供则整体覆盖（note/color 传空串视为清空）。
        let affected = conn
            .execute(
                "UPDATE bookmarks SET title = COALESCE(?1, title), note = COALESCE(?2, note), \
                        color = COALESCE(?3, color), updated_at = ?4 WHERE id = ?5",
                params![title, note, color, now_utc(), id],
            )
            .map_err(|e| db_err("更新书签失败", e))?;
        if affected == 0 {
            return Err(ApiError::new(ApiErrorCode::NotFound, "找不到该书签", false));
        }
        let document_id: i64 = conn
            .query_row(
                "SELECT document_id FROM bookmarks WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .map_err(|e| db_err("读取书签所属文档失败", e))?;
        BookmarkRepo::list(self, conn, document_id)?
            .into_iter()
            .find(|b| b.id == id)
            .ok_or_else(|| ApiError::new(ApiErrorCode::Internal, "更新后读不到书签", true))
    }

    fn delete(&self, conn: &Connection, id: i64) -> Result<(), ApiError> {
        let affected = conn
            .execute("DELETE FROM bookmarks WHERE id = ?1", params![id])
            .map_err(|e| db_err("删除书签失败", e))?;
        if affected == 0 {
            return Err(ApiError::new(ApiErrorCode::NotFound, "找不到该书签", false));
        }
        Ok(())
    }
}

impl ProgressRepo for SqlRepos {
    fn get(
        &self,
        conn: &Connection,
        document_id: i64,
    ) -> Result<Option<crate::contracts::dto::ProgressDto>, ApiError> {
        use crate::contracts::dto::{ProgressDto, ReadMode};
        let mut stmt = conn
            .prepare(
                "SELECT document_id, page_no, scroll_ratio, zoom, mode, updated_at \
                 FROM reading_progress WHERE document_id = ?1",
            )
            .map_err(|e| db_err("准备进度查询失败", e))?;
        let mut rows = stmt
            .query_map(params![document_id], |row| {
                Ok(ProgressDto {
                    document_id: row.get(0)?,
                    page_no: row.get(1)?,
                    scroll_ratio: row.get(2)?,
                    zoom: row.get(3)?,
                    mode: match row.get::<_, String>(4)?.as_str() {
                        "single" => ReadMode::Single,
                        _ => ReadMode::Continuous,
                    },
                    updated_at: row.get(5)?,
                })
            })
            .map_err(|e| db_err("执行进度查询失败", e))?;
        match rows.next() {
            Some(Ok(p)) => Ok(Some(p)),
            Some(Err(e)) => Err(db_err("读取进度失败", e)),
            None => Ok(None),
        }
    }

    fn upsert(
        &self,
        conn: &Connection,
        p: &crate::contracts::dto::ProgressDto,
    ) -> Result<(), ApiError> {
        if p.page_no < 1 {
            return Err(ApiError::new(ApiErrorCode::InvalidArg, "参数不合法", false)
                .with_detail("pageNo 必须 >= 1"));
        }
        let ratio = p.scroll_ratio.clamp(0.0, 1.0);
        // v1 includes second precision timestamps. Compare instants, never lexical
        // strings ("00Z" sorts after "00.100Z"). A delayed IPC cannot rewind history.
        let changed=conn.execute(
            "INSERT INTO reading_progress (document_id, page_no, scroll_ratio, zoom, mode, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6) \
             ON CONFLICT(document_id) DO UPDATE SET page_no = excluded.page_no, \
                 scroll_ratio = excluded.scroll_ratio, zoom = excluded.zoom, \
                 mode = excluded.mode, updated_at = excluded.updated_at
               WHERE julianday(CASE WHEN reading_progress.updated_at GLOB '????-??-??*'
                                THEN reading_progress.updated_at END) IS NULL
                  OR (excluded.updated_at GLOB '????-??-??*' AND
                      julianday(excluded.updated_at)>=julianday(reading_progress.updated_at))",
            params![p.document_id, p.page_no, ratio, p.zoom, match p.mode { crate::contracts::dto::ReadMode::Single => "single", _ => "continuous" }, p.updated_at],
        )
        .map_err(|e| db_err("写入进度失败", e))?;
        if changed == 0 {
            return Ok(());
        }
        // A corrected v1 clock can put progress ordering ahead of UTC.
        // Keep an actual touch_opened time in that case. Using delivery
        // time instead could promote A after the reader already opened B.
        // Only a missing, invalid or itself future history needs a fallback.
        conn.execute(
            "UPDATE documents SET last_opened_at=
               CASE WHEN julianday(?1)>julianday('now')
                    THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE ?1 END
             WHERE id=?2
             AND (julianday(CASE WHEN last_opened_at GLOB '????-??-??*' THEN last_opened_at END) IS NULL
                  OR (?1 GLOB '????-??-??*' AND julianday(?1)>=julianday(last_opened_at)
                      AND (julianday(?1)<=julianday('now') OR julianday(last_opened_at)>julianday('now'))))",
            params![p.updated_at, p.document_id],
        )
        .map_err(|e| db_err("更新最近打开时间失败", e))?;
        Ok(())
    }
}
