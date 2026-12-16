//! All blocking work runs off the WebView event loop. Resolve the active path
//! for every request, including cache hits and a reused SQLite row id.
use std::{
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::Instant,
};
use tauri::http::{
    header::{CACHE_CONTROL, ETAG},
    Method, Request, Response,
};

use super::{cache::SourceError, *};
use crate::{
    error::{ApiError, ApiErrorCode},
    state::AppState,
};

static REQUEST: AtomicU64 = AtomicU64::new(0);
static HELD: AtomicU64 = AtomicU64::new(0);
static PEAK: AtomicU64 = AtomicU64::new(0);

/// Rust response buffer demand through submission. Does not include IPC or
/// WebView copies. The reservation starts just before the allocation/read.
pub struct ResponseBytes(u64);
impl Drop for ResponseBytes {
    fn drop(&mut self) {
        HELD.fetch_sub(self.0, Ordering::Relaxed);
    }
}

pub fn serve(state: &AppState, request: Request<Vec<u8>>) -> (Response<Vec<u8>>, ResponseBytes) {
    let start = Instant::now();
    let request_id = REQUEST.fetch_add(1, Ordering::Relaxed);
    let id = parse_document_id(&request.uri().to_string()).filter(|id| *id > 0);
    let (mut response, held) = serve_pdf(state, request, id);
    response.headers_mut().insert(
        "x-legere-request-id",
        tauri::http::HeaderValue::from(request_id),
    );
    response.headers_mut().insert(
        CACHE_CONTROL,
        tauri::http::HeaderValue::from_static("no-store"),
    );
    tracing::debug!(
        request_id,
        document_id = id.unwrap_or_default(),
        status = response.status().as_u16(),
        body_len = response.body().len(),
        peak_held = PEAK.load(Ordering::Relaxed),
        elapsed_us = start.elapsed().as_micros() as u64,
        "pdf:// 响应"
    );
    (response, held)
}

fn serve_pdf(
    state: &AppState,
    request: Request<Vec<u8>>,
    id: Option<i64>,
) -> (Response<Vec<u8>>, ResponseBytes) {
    let head = request.method() == Method::HEAD;
    let range = request.headers().get("range").and_then(|v| v.to_str().ok());
    let error = |status, reason: String| {
        let plan = plan_error(status, reason);
        let body = if head { vec![] } else { plan.body_bytes() };
        (build_response(&plan, body), ResponseBytes(0))
    };
    if !head && request.method() != Method::GET {
        return error(405, "只允许读取文档".into());
    }
    let Some(doc_id) = id else {
        return error(400, "无效的文档标识".into());
    };
    let version = request
        .uri()
        .query()
        .unwrap_or_default()
        .split('&')
        .find_map(|arg| arg.strip_prefix("rev="));
    let lookup = state.with_db(|db| db.with_read(|conn| {
        let (path, rev, identity) = conn.query_row(
            "SELECT d.abs_path,d.source_rev,d.file_identity FROM documents d JOIN library_roots r ON d.library_root_id = r.id
             WHERE d.id = ?1 AND d.deleted_at IS NULL AND r.enabled = 1", [doc_id],
            |row| Ok((row.get::<_,String>(0)?,row.get::<_,i64>(1)?,row.get::<_,Option<String>>(2)?)),
        ).map_err(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false),
            other => crate::db::db_err("查询文档来源失败", other),
        })?;
        if version.is_some_and(|s| s.parse::<i64>().ok() != Some(rev)) {
            return Err(ApiError::new(ApiErrorCode::NotFound, "文档已更改，请重新打开", false));
        }
        Ok((PathBuf::from(path), identity))
    }));
    let source = match lookup
        .map_err(SourceError::Lookup)
        .and_then(|(path, identity)| {
            state
                .pdf_cache
                .source_registered(doc_id, path, identity.as_deref())
        }) {
        Ok(source) => source,
        Err(SourceError::Replaced) => {
            return error(409, "文献路径已变化，请刷新文献库后重试".into());
        }
        Err(SourceError::Lookup(err)) => {
            return error(status_for_lookup_error(&err), lookup_error_reason(&err))
        }
        Err(SourceError::Io(path, err)) => {
            return error(status_for_io_error(&err), io_error_reason(&path, &err))
        }
    };
    let plan = plan_ok(range, source.size);
    let mut meter = ResponseBytes(0);
    let body = if head {
        Vec::new()
    } else if let Some((offset, len)) = plan.span {
        meter.0 = len;
        let active = HELD.fetch_add(len, Ordering::Relaxed) + len;
        PEAK.fetch_max(active, Ordering::Relaxed);
        let changed = || {
            state.pdf_cache.invalidate(doc_id);
            error(409, cache::SourceChanged.to_string())
        };
        match state.pdf_cache.read(&source, offset, len) {
            Ok(bytes) if bytes.len() as u64 == len && source.is_current() => bytes,
            Ok(_) => return changed(),
            Err(err)
                if err
                    .get_ref()
                    .is_some_and(|e| e.is::<cache::SourceChanged>()) =>
            {
                return changed()
            }
            Err(err) => {
                return error(
                    status_for_io_error(&err),
                    io_error_reason(&source.path, &err),
                )
            }
        }
    } else {
        plan.body_bytes()
    };
    let mut response = build_response(&plan, body);
    if let Ok(tag) = source.etag().parse() {
        response.headers_mut().insert(ETAG, tag);
    }
    (response, meter)
}

#[cfg(test)]
mod identity;

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn live_source_is_checked_on_every_request_even_when_the_span_is_cached() {
        let root = std::env::temp_dir().join(format!(
            "legere-protocol-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let state = AppState::new(root.clone());
        let get = |method: &str, id: &str, range: Option<&str>| {
            let mut request = Request::builder()
                .method(method)
                .uri(format!("http://pdf.localhost/doc/{id}"));
            if let Some(value) = range {
                request = request.header("range", value);
            }
            serve(&state, request.body(Vec::new()).unwrap()).0
        };
        assert_eq!(get("GET", "0", None).status(), 400);
        assert_eq!(get("GET", "1", None).status(), 500);
        assert_eq!(get("POST", "1", None).status(), 405);
        let db = crate::db::Db::open(&root.join("legere.db")).unwrap();
        let path = root.join("first.pdf");
        let other = root.join("second.pdf");
        fs::write(&path, b"0123456789").unwrap();
        fs::write(&other, b"abcdefghij").unwrap();
        db.with_write(|c| {
            c.execute("INSERT INTO library_roots(id,path,display_name,created_at)
                VALUES(1,?1,'test','now')", [root.to_str().unwrap()]).unwrap();
            c.execute("INSERT INTO documents(id,library_root_id,rel_path,rel_path_key,abs_path,abs_path_key,
                file_name,size_bytes,mtime_ms,created_at,updated_at)
                VALUES(1,1,'first.pdf','first.pdf',?1,?1,'first.pdf',10,0,'now','now')",
                [path.to_str().unwrap()]).unwrap();
            Ok(())
        }).unwrap();
        state.install_db(db);
        let head = get("HEAD", "1?rev=1", None);
        assert_eq!(head.status(), 200);
        assert!(head.body().is_empty());
        assert_eq!(head.headers()["content-length"], "10");
        let r = get("GET", "1?rev=1", Some("bytes=-3"));
        assert_eq!(r.status(), 206);
        assert_eq!(r.headers()["content-range"], "bytes 7-9/10");
        assert_eq!(r.headers()[ETAG], head.headers()[ETAG]);
        assert_ne!(
            r.headers()["x-legere-request-id"],
            head.headers()["x-legere-request-id"]
        );
        assert_eq!(r.body(), b"789");
        assert_eq!(get("GET", "1", Some("bytes=10-")).status(), 416);
        assert_eq!(get("GET", "1?rev=bogus", None).status(), 404);
        state
            .db()
            .unwrap()
            .with_write(|c| {
                c.execute(
                    "UPDATE documents SET abs_path=?1,abs_path_key=?1,source_rev=2 WHERE id=1",
                    [other.to_str().unwrap()],
                )
                .unwrap();
                Ok(())
            })
            .unwrap();
        assert_eq!(get("GET", "1?rev=1", Some("bytes=-3")).status(), 404);
        let moved = get("GET", "1?rev=2", Some("bytes=-3"));
        assert_ne!(r.headers()[ETAG], moved.headers()[ETAG]);
        assert_eq!(moved.body(), b"hij");
        for sql in [
            "UPDATE library_roots SET enabled=0",
            "UPDATE library_roots SET enabled=1; UPDATE documents SET deleted_at='now'",
            "DELETE FROM library_roots",
        ] {
            state
                .db()
                .unwrap()
                .with_write(|c| {
                    c.execute_batch(sql).unwrap();
                    Ok(())
                })
                .unwrap();
            assert_eq!(get("GET", "1?rev=2", Some("bytes=-3")).status(), 404);
        }
        drop(state);
        fs::remove_dir_all(root).unwrap();
    }
}
