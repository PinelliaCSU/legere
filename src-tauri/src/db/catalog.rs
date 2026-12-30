//! 目录只聚合当前层级。列表、最近阅读和搜索共用同一文献投影。
use rusqlite::{params_from_iter, types::Value, Connection, OptionalExtension, Row};

use super::{db_err, Db};
use crate::contracts::dto::{
    DirectoryPageDto, DirectoryQuery, DocumentDto, DocumentFileType, DocumentQuery, DocumentSort,
    FolderDto, LibraryResumeDto, MetaState, PageDto, SortOrder, TextState,
};
use crate::error::{ApiError, ApiErrorCode};

const DOC_COLUMNS: &str = "d.id, d.library_root_id, d.file_name, d.rel_path, d.size_bytes, \
    d.mtime_ms, d.page_count, d.pdf_title, d.pdf_author, d.meta_state, d.text_state, \
    d.last_opened_at, p.document_id IS NOT NULL, p.page_no";
const DOC_TABLES: &str = "documents d LEFT JOIN reading_progress p ON p.document_id = d.id";
// Match the expression indexes in 002/003. SQLite interprets the text "now"
// as a non-deterministic date, which is invalid in a persistent index.
pub(crate) const LAST_READ_TIME: &str =
    "julianday(CASE WHEN d.last_opened_at GLOB '????-??-??*' THEN d.last_opened_at END)";
pub(crate) const RECENT_TIME: &str =
    "julianday(CASE WHEN COALESCE(d.last_opened_at,d.created_at) GLOB '????-??-??*'
        THEN COALESCE(d.last_opened_at,d.created_at) END)";

pub(crate) fn snapshot<T>(
    db: &Db,
    read: impl FnOnce(&Connection) -> Result<T, ApiError>,
) -> Result<T, ApiError> {
    db.with_read(|conn| {
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| db_err("打开只读快照失败", e))?;
        let result = read(&tx)?;
        tx.commit().map_err(|e| db_err("结束只读快照失败", e))?;
        Ok(result)
    })
}

fn document(row: &Row<'_>) -> rusqlite::Result<DocumentDto> {
    Ok(DocumentDto {
        id: row.get(0)?,
        library_root_id: row.get(1)?,
        file_name: row.get(2)?,
        rel_path: row.get(3)?,
        size_bytes: row.get(4)?,
        mtime_ms: row.get(5)?,
        page_count: row.get(6)?,
        pdf_title: row.get(7)?,
        pdf_author: row.get(8)?,
        meta_state: match row.get::<_, String>(9)?.as_str() {
            "ok" => MetaState::Ok,
            "failed" => MetaState::Failed,
            _ => MetaState::Pending,
        },
        text_state: match row.get::<_, String>(10)?.as_str() {
            "indexing" => TextState::Indexing,
            "indexed" => TextState::Indexed,
            "no_text" => TextState::NoText,
            "failed" => TextState::Failed,
            _ => TextState::Pending,
        },
        last_opened_at: row.get(11)?,
        has_progress: row.get(12)?,
        progress_page: row.get(13)?,
    })
}

pub(crate) fn document_by_id(conn: &Connection, id: i64) -> Result<DocumentDto, ApiError> {
    conn.prepare_cached(&format!(
        "SELECT {DOC_COLUMNS} FROM {DOC_TABLES} WHERE d.id=?1 AND d.deleted_at IS NULL",
    ))
    .and_then(|mut stmt| stmt.query_row([id], document))
    .map_err(|e| db_err("检索结果读取文献失败", e))
}

// 每次打开主页只取一次最近阅读与有效的自动续读 ID。无需装载书签、目录或全部文献。
pub fn resume(db: &Db) -> Result<LibraryResumeDto, ApiError> {
    snapshot(db, |conn| {
        let latest = conn
            .query_row(
                &format!(
                    "SELECT {DOC_COLUMNS} FROM {DOC_TABLES}
                 WHERE d.deleted_at IS NULL AND d.last_opened_at IS NOT NULL
                    AND {LAST_READ_TIME} IS NOT NULL
                 ORDER BY {LAST_READ_TIME} DESC,d.id DESC LIMIT 1"
                ),
                [],
                document,
            )
            .optional()
            .map_err(|e| db_err("读取最后阅读失败", e))?;
        let active_document_id = conn
            .query_row(
                "SELECT d.id FROM app_settings s JOIN documents d ON d.id=CAST(s.value AS INTEGER)
             WHERE s.key='reader.lastDocumentId' AND trim(s.value)=CAST(d.id AS TEXT)
                AND d.id>0 AND d.deleted_at IS NULL",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| db_err("读取续读文献失败", e))?;
        Ok(LibraryResumeDto {
            active_document_id,
            latest,
        })
    })
}

pub(crate) fn recent(conn: &Connection, limit: i64) -> Result<Vec<DocumentDto>, ApiError> {
    let sql = format!(
        "SELECT {DOC_COLUMNS} FROM {DOC_TABLES} WHERE d.deleted_at IS NULL
         ORDER BY {RECENT_TIME} DESC,d.id DESC LIMIT ?1"
    );
    let mut stmt = conn
        .prepare_cached(&sql)
        .map_err(|e| db_err("准备最近文献失败", e))?;
    let rows = stmt
        .query_map([limit], document)
        .map_err(|e| db_err("查询最近文献失败", e))?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| db_err("读取最近文献失败", e))
}

fn json_list(list: &impl serde::Serialize) -> Result<String, ApiError> {
    serde_json::to_string(list).map_err(|e| ApiError::internal(e.to_string()))
}

pub fn list(conn: &Connection, query: &DocumentQuery) -> Result<PageDto<DocumentDto>, ApiError> {
    let offset = query.offset.max(0);
    let limit = query.limit.clamp(1, 200);
    let mut filters = "d.deleted_at IS NULL".to_owned();
    let mut values = Vec::<Value>::new();
    if let Some(ids) = query.root_ids.as_ref().filter(|ids| !ids.is_empty()) {
        if ids.len() == 1 {
            filters.push_str(" AND d.library_root_id=?");
            values.push(ids[0].into());
        } else {
            filters.push_str(" AND d.library_root_id IN (SELECT value FROM json_each(?))");
            values.push(json_list(ids)?.into());
        }
    }
    if let Some(path) = query.folder.as_deref().filter(|p| !p.is_empty()) {
        // SQLite BINARY 中 '/' 与 '0' 相邻，使用范围可保留索引并精确区分 "a/" 与 "ab/"。
        filters.push_str(" AND d.rel_path>=? AND d.rel_path<?");
        values.extend([format!("{path}/").into(), format!("{path}0").into()]);
    }
    if let Some(file_type) = query.file_type {
        let suffix = match file_type {
            DocumentFileType::Pdf => ".pdf",
            DocumentFileType::Markdown => ".md",
            DocumentFileType::Txt => ".txt",
        };
        filters.push_str(" AND substr(d.file_name, -?) COLLATE NOCASE = ?");
        values.extend([(suffix.len() as i64).into(), suffix.to_owned().into()]);
    }
    if let Some(text) = query.text.as_ref().filter(|text| !text.is_empty()) {
        let escaped = text
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        let pattern = format!("%{escaped}%");
        filters.push_str(" AND (d.file_name LIKE ? ESCAPE '\\' OR d.pdf_title LIKE ? ESCAPE '\\')");
        values.extend([pattern.clone().into(), pattern.into()]);
    }
    if let Some(states) = query
        .text_states
        .as_ref()
        .filter(|states| !states.is_empty())
    {
        filters.push_str(" AND d.text_state IN (SELECT value FROM json_each(?))");
        values.push(json_list(states)?.into());
    }
    let field = match query.sort {
        DocumentSort::Name => "d.file_name COLLATE NOCASE",
        DocumentSort::Size => "d.size_bytes",
        DocumentSort::Added => "d.created_at",
        DocumentSort::Recent => RECENT_TIME,
    };
    let dir = if query.order == SortOrder::Asc {
        "ASC"
    } else {
        "DESC"
    };
    // Filename suffix and filename/metadata substring filters scan matching scope. Count
    // their matches in the same pass. In the ordinary paging path, keep the
    // count and id scan index-only and join progress only for the current page.
    let filtered =
        query.file_type.is_some() || query.text.as_ref().is_some_and(|text| !text.is_empty());
    let order = format!("{field} {dir}, d.id {dir}");
    let sql = if filtered {
        format!(
            "WITH matches AS MATERIALIZED (
                 SELECT d.id, {field} AS sk FROM documents d WHERE {filters}
             ), page AS (
                 SELECT id FROM matches ORDER BY sk {dir}, id {dir} LIMIT ? OFFSET ?
             )
             SELECT {DOC_COLUMNS}, totals.n AS total
             FROM (SELECT COUNT(*) AS n FROM matches) totals
             LEFT JOIN page ON 1 LEFT JOIN documents d ON d.id=page.id
             LEFT JOIN reading_progress p ON p.document_id=d.id ORDER BY {order}"
        )
    } else {
        format!(
            "SELECT {DOC_COLUMNS} FROM {DOC_TABLES} WHERE d.id IN (
                 SELECT d.id FROM documents d WHERE {filters} ORDER BY {order} LIMIT ? OFFSET ?
             ) ORDER BY {order}"
        )
    };
    let mut total = if filtered {
        0
    } else {
        conn.prepare_cached(&format!("SELECT COUNT(*) FROM documents d WHERE {filters}"))
            .and_then(|mut stmt| stmt.query_row(params_from_iter(&values), |row| row.get(0)))
            .map_err(|e| db_err("统计文献失败", e))?
    };
    values.extend([limit.into(), offset.into()]);
    let mut stmt = conn
        .prepare_cached(&sql)
        .map_err(|e| db_err("准备文献列表失败", e))?;
    let mut rows = stmt
        .query(params_from_iter(&values))
        .map_err(|e| db_err("查询文献列表失败", e))?;
    let mut items = Vec::with_capacity(limit as usize);
    while let Some(row) = rows.next().map_err(|e| db_err("遍历文献列表失败", e))? {
        if filtered && items.is_empty() {
            total = row.get("total").map_err(|e| db_err("读取匹配数失败", e))?;
            if row
                .get::<_, Option<i64>>(0)
                .map_err(|e| db_err("读取文献编号失败", e))?
                .is_none()
            {
                break;
            }
        }
        items.push(document(row).map_err(|e| db_err("读取文献列表失败", e))?);
    }
    Ok(PageDto {
        items,
        total,
        offset,
        limit,
    })
}

pub fn directory(db: &Db, query: &DirectoryQuery) -> Result<DirectoryPageDto, ApiError> {
    let root_id = query.root_id;
    let path = &query.path;
    if root_id.is_none() && !path.is_empty() {
        return Err(ApiError::new(
            ApiErrorCode::InvalidArg,
            "请选择文献库",
            false,
        ));
    }
    let offset = query.offset.max(0);
    let limit = query.limit.clamp(1, 200);
    let (mut folders, documents) = db.with_read(|conn| {
        if let Some(root_id) = root_id {
            children(conn, root_id, path)
        } else {
            roots(conn)
        }
    })?;
    // Sort only sibling names, never documents or complete paths. Match SQLite NOCASE.
    folders.sort_unstable_by(|a, b| {
        let lower = |byte: u8| byte.to_ascii_lowercase();
        a.name
            .bytes()
            .map(lower)
            .cmp(b.name.bytes().map(lower))
            .then_with(|| a.name.cmp(&b.name))
            .then(a.root_id.cmp(&b.root_id))
    });
    let total = folders.len() as i64;
    let mut items = Vec::with_capacity(limit as usize);
    for mut folder in folders
        .into_iter()
        .skip(offset as usize)
        .take(limit as usize)
    {
        if root_id.is_some() {
            folder.path = if path.is_empty() {
                folder.name.clone()
            } else {
                format!("{path}/{}", folder.name)
            };
        }
        items.push(folder);
    }
    Ok(DirectoryPageDto {
        items,
        total,
        documents,
        offset,
        limit,
    })
}

fn roots(conn: &Connection) -> Result<(Vec<FolderDto>, i64), ApiError> {
    // Scan the narrow path index once. Looking up a document's full row to
    // discover whether its path has a slash makes this cost proportional to metadata size.
    let mut stmt = conn
        .prepare_cached(
            "SELECT r.id,r.display_name,f.n,f.children FROM (
            SELECT library_root_id,COUNT(*) AS n,MAX(instr(rel_path,'/')>0) AS children
            FROM documents INDEXED BY idx_docs_catalog WHERE deleted_at IS NULL
            GROUP BY library_root_id
         ) f JOIN library_roots r ON r.id=f.library_root_id",
        )
        .map_err(|e| db_err("准备库根计数失败", e))?;
    let rows = stmt
        .query_map([], |row| {
            Ok(FolderDto {
                root_id: row.get(0)?,
                name: row.get(1)?,
                doc_count: row.get(2)?,
                has_children: row.get(3)?,
                path: String::new(),
            })
        })
        .map_err(|e| db_err("查询库根失败", e))?;
    let items: Vec<_> = rows
        .collect::<Result<_, _>>()
        .map_err(|e| db_err("读取库根失败", e))?;
    let total = items.iter().map(|root| root.doc_count).sum();
    Ok((items, total))
}

fn children(
    conn: &Connection,
    root_id: i64,
    path: &str,
) -> Result<(Vec<FolderDto>, i64), ApiError> {
    // A binary prefix range keeps descendants of each child adjacent. Stream
    // the borrowed UTF-8 path and allocate one name per sibling, not per book.
    let prefix = if path.is_empty() {
        String::new()
    } else {
        format!("{path}/")
    };
    let mut values = vec![Value::Integer(root_id)];
    let range = if prefix.is_empty() {
        ""
    } else {
        values.extend([prefix.clone().into(), format!("{path}0").into()]);
        " AND rel_path>=? AND rel_path<?"
    };
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT rel_path FROM documents INDEXED BY idx_docs_catalog
         WHERE library_root_id=? AND deleted_at IS NULL{range} ORDER BY rel_path"
        ))
        .map_err(|e| db_err("准备目录查询失败", e))?;
    let mut rows = stmt
        .query(params_from_iter(&values))
        .map_err(|e| db_err("执行目录查询失败", e))?;
    let mut items = Vec::<FolderDto>::new();
    let mut documents = 0;
    while let Some(row) = rows.next().map_err(|e| db_err("遍历目录失败", e))? {
        documents += 1;
        let relative = row
            .get_ref(0)
            .map_err(|e| db_err("读取目录失败", e))?
            .as_str()
            .map_err(|_| ApiError::internal("目录路径编码无效"))?;
        let Some((name, tail)) = relative
            .strip_prefix(&prefix)
            .and_then(|rest| rest.split_once('/'))
        else {
            continue;
        };
        if let Some(last) = items.last_mut().filter(|f| f.name == name) {
            last.doc_count += 1;
            last.has_children |= tail.contains('/');
        } else {
            items.push(FolderDto {
                root_id,
                path: String::new(),
                name: name.to_owned(),
                doc_count: 1,
                has_children: tail.contains('/'),
            });
        }
    }
    Ok((items, documents))
}
