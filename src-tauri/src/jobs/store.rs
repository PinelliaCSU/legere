//! Durable priority queue. A claim and every state transition take a short
//! BEGIN IMMEDIATE transaction. No queue mutex spans a database operation.
use rusqlite::{params, Connection, OptionalExtension};
use std::path::PathBuf;

use crate::contracts::dto::{IndexCurrentDto, IndexStatusDto, IndexWorkerOwner};
use crate::contracts::evt::{IndexJobFinishedEvent, JobFinishState};
use crate::db::{db_err, now_utc, Db};
use crate::error::{ApiError, ApiErrorCode};

const MAX_RETRIES: i64 = 3;
const GC_PAGES: i64 = 128;

/// owner is replaced on every claim, even when resuming preempted work.
#[derive(Clone, Debug)]
pub(crate) struct Job {
    pub id: i64,
    pub document_id: i64,
    pub source_rev: i64,
    pub generation: i64,
    pub owner: String,
    pub priority: i32,
    pub attempts: i64,
    pub path: PathBuf,
    pub size: i64,
    pub mtime: i64,
    pub identity: Option<String>,
    pub processed: i64,
    // A metadata job reconciles an observed path change with the whole
    // inventory before this document may acquire a new native identity.
    pub recheck: Option<(i64, PathBuf)>,
}

pub(crate) fn canceled() -> ApiError {
    ApiError::new(ApiErrorCode::Canceled, "索引已取消或文件已变化", false)
}

/// Called inside the scanner's existing mutation transaction. The partial
/// unique index deduplicates live jobs and allows a queued priority to improve.
pub fn enqueue(conn: &Connection, document_id: i64, priority: i32) -> Result<i64, ApiError> {
    conn.prepare_cached(
        "INSERT INTO indexing_jobs(document_id,source_rev,kind,priority,state,enqueued_at)
         SELECT id,source_rev,'text',?2,'queued',?3 FROM documents WHERE id=?1 AND deleted_at IS NULL
         ON CONFLICT(document_id,source_rev) WHERE state IN ('queued','running')
         DO UPDATE SET priority=MIN(indexing_jobs.priority,excluded.priority)
         RETURNING id"
    )
    .and_then(|mut stmt| stmt.query_row(params![document_id,priority,now_utc()], |r| r.get(0)))
    .optional().map_err(|e| db_err("登记索引任务失败", e))?
    .ok_or_else(|| ApiError::new(ApiErrorCode::NotFound, "找不到该文献", false))
}

pub(crate) fn rebuild_all(db: &Db, root_id: Option<i64>) -> Result<usize, ApiError> {
    // A library can contain hundreds of thousands of books. Bound the write
    // reservation even when no PDF needs immediate extraction. Scans enqueue
    // later additions in their own transactions.
    let ceiling: i64 = db.with_read(|c| {
        c.query_row("SELECT last_id FROM document_sequence", [], |row| {
            row.get(0)
        })
        .map_err(|e| db_err("读取文献库范围失败", e))
    })?;
    let mut cursor = i64::MIN;
    let mut count = 0;
    loop {
        let ids=db.with_read(|c|{
            let mut stmt=c.prepare_cached(
                "SELECT id FROM documents WHERE deleted_at IS NULL AND (?1 IS NULL OR library_root_id=?1)
                 AND id>?2 AND id<=?3 ORDER BY id LIMIT 64"
            ).map_err(|e|db_err("准备重建范围失败",e))?;
            let rows=stmt.query_map(params![root_id,cursor,ceiling],|r|r.get::<_,i64>(0))
                .map_err(|e|db_err("查询重建范围失败",e))?;
            rows.collect::<Result<Vec<_>,_>>().map_err(|e|db_err("读取重建范围失败",e))
        })?;
        let Some(&last) = ids.last() else {
            break;
        };
        count += db.transaction(|conn| {
            let mut stmt=conn.prepare_cached(
            "INSERT INTO indexing_jobs(document_id,source_rev,kind,priority,state,enqueued_at)
             SELECT id,source_rev,'reindex',10,'queued',?1 FROM documents
             WHERE id=?3 AND deleted_at IS NULL AND (?2 IS NULL OR library_root_id=?2)
             ON CONFLICT(document_id,source_rev) WHERE state IN ('queued','running') DO NOTHING"
            ).map_err(|e|db_err("准备批量重建失败",e))?;
            let now = now_utc();
            let mut inserted = 0;
            for id in &ids {
                inserted += stmt
                    .execute(params![now, root_id, id])
                    .map_err(|e| db_err("批量登记重建任务失败", e))?;
            }
            Ok(inserted)
        })?;
        cursor = last;
        #[cfg(test)]
        super::gates::reach("rebuild_queued");
    }
    Ok(count)
}

/// Reclaim only after obtaining the process-wide worker lease.
pub(crate) fn recover(db: &Db) -> Result<(), ApiError> {
    db.transaction(|conn| {
        conn.execute_batch(
            "UPDATE index_generations SET state='retired' WHERE state='building';
             UPDATE indexing_jobs SET state='queued',owner=NULL,started_at=NULL
               WHERE state='running' OR (state='queued' AND owner IS NOT NULL);
             UPDATE documents SET text_state='pending'
               WHERE text_state='indexing' AND active_gen IS NULL;",
        )
        .map_err(|e| db_err("恢复索引任务失败", e))
    })
}

pub(crate) fn claim(db: &Db) -> Result<Option<Job>, ApiError> {
    db.transaction(|c| {
        let row = c.query_row(
            "SELECT j.id,j.document_id,j.source_rev,j.priority,j.attempts,s.abs_path,
                    s.size_bytes,s.mtime_ms,s.file_identity,j.owner,j.kind='meta',s.root_id,s.root_path
             FROM indexing_jobs j JOIN job_sources s ON s.job_id=j.id
             WHERE j.state='queued' AND j.ready_at_ms<=unixepoch('subsec')*1000
             ORDER BY j.priority,j.id LIMIT 1", [], |r| {
                Ok((Job {
                    id: r.get(0)?, document_id: r.get(1)?, source_rev: r.get(2)?,
                    priority: r.get(3)?, attempts: r.get(4)?, path: PathBuf::from(r.get::<_,String>(5)?),
                    size: r.get(6)?, mtime: r.get(7)?, identity: r.get(8)?,
                    generation: 0, processed: 0, owner: String::new(),
                    recheck: if r.get::<_,bool>(10)? {
                        Some((r.get(11)?,PathBuf::from(r.get::<_,String>(12)?)))
                    } else {None},
                }, r.get::<_, Option<String>>(9)?))
            },
        ).optional().map_err(|e| db_err("选择索引任务失败", e))?;
        let Some((mut job, prior)) = row else { return Ok(None); };
        let result = if let Some(owner) = prior {
            c.query_row(
                "UPDATE index_generations SET owner=lower(hex(randomblob(16)))
                 WHERE owner=?1 AND state='building' AND document_id=?2 AND source_rev=?3
                 RETURNING generation,owner,processed_pages",
                params![owner,job.document_id,job.source_rev], generation_row,
            )
        } else {
            c.query_row(
                "INSERT INTO index_generations(document_id,source_rev,state)
                 VALUES(?1,?2,'building') RETURNING generation,owner,processed_pages",
                params![job.document_id,job.source_rev], generation_row,
            )
        };
        (job.generation,job.owner,job.processed) = result.map_err(|e| db_err("分配候选代次失败",e))?;
        let changed = c.execute(
            "UPDATE indexing_jobs SET state='running',owner=?1,started_at=?2,error_code=NULL,error_msg=NULL
             WHERE id=?3 AND state='queued'", params![job.owner,now_utc(),job.id],
        ).map_err(|e| db_err("领取索引任务失败", e))?;
        if changed != 1 { return Err(canceled()); }
        if !owns(c,&job)? {
            cancel_in(c,job.id)?;
            return Ok(None);
        }
        c.execute("UPDATE documents SET text_state='indexing' WHERE id=?1 AND active_gen IS NULL",
            [job.document_id]).map_err(|e| db_err("设置索引状态失败", e))?;
        Ok(Some(job))
    })
}

fn generation_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<(i64, String, i64)> {
    Ok((r.get(0)?, r.get(1)?, r.get(2)?))
}

/// Validate the persisted source and owner inside the same transaction that
/// changes the index. A recycled document id or a delayed worker cannot match.
pub(crate) fn owns(c: &Connection, job: &Job) -> Result<bool, ApiError> {
    c.prepare_cached(
        "SELECT EXISTS (
           SELECT 1 FROM indexing_jobs j
           JOIN job_sources s ON s.job_id=j.id
           JOIN live_sources d ON d.document_id=j.document_id AND d.source_rev=j.source_rev
             AND d.root_id=s.root_id AND d.root_path=s.root_path AND d.abs_path=s.abs_path
             AND d.size_bytes=s.size_bytes AND d.mtime_ms=s.mtime_ms
             AND (s.file_identity IS NULL OR d.file_identity=s.file_identity)
           JOIN index_generations g ON g.owner=j.owner AND g.document_id=j.document_id
             AND g.source_rev=j.source_rev AND g.state='building'
           WHERE j.id=?1 AND j.state='running' AND j.owner=?2 AND j.document_id=?3
             AND j.source_rev=?4 AND g.generation=?5)",
    )
    .and_then(|mut stmt| {
        stmt.query_row(
            params![
                job.id,
                job.owner,
                job.document_id,
                job.source_rev,
                job.generation
            ],
            |r| r.get(0),
        )
    })
    .map_err(|e| db_err("检查索引任务所有权失败", e))
}

pub(crate) fn ensure_owner(c: &Connection, job: &Job) -> Result<(), ApiError> {
    if owns(c, job)? {
        Ok(())
    } else {
        Err(canceled())
    }
}

pub(crate) fn cancel(db: &Db, job_id: i64) -> Result<bool, ApiError> {
    db.transaction(|c| cancel_in(c, job_id))
}

fn cancel_in(c: &Connection, id: i64) -> Result<bool, ApiError> {
    c.execute(
        "UPDATE index_generations SET state='retired' WHERE state='building'
         AND owner=(SELECT owner FROM indexing_jobs WHERE id=?1 AND state IN ('queued','running'))",
        [id],
    )
    .map_err(|e| db_err("撤销候选索引失败", e))?;
    let doc: Option<i64> = c
        .query_row(
            "UPDATE indexing_jobs SET state='canceled',owner=NULL,finished_at=?1
         WHERE id=?2 AND state IN ('queued','running') RETURNING document_id",
            params![now_utc(), id],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| db_err("取消索引任务失败", e))?;
    let Some(doc) = doc else {
        return Ok(false);
    };
    c.execute(
        "UPDATE documents SET text_state='pending'
         WHERE id=?1 AND active_gen IS NULL AND text_state='indexing'",
        [doc],
    )
    .map_err(|e| db_err("撤销文档索引状态失败", e))?;
    Ok(true)
}

/// At a batch boundary park the durable continuation, then let the normal
/// queue select the foreground job. No suspended lopdf document stays in RAM.
pub(crate) fn yield_if_needed(c: &Connection, job: &Job) -> Result<bool, ApiError> {
    let higher: bool = c
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM indexing_jobs
         WHERE state='queued' AND ready_at_ms<=unixepoch('subsec')*1000 AND priority <
           (SELECT priority FROM indexing_jobs WHERE id=?1))",
        )
        .and_then(|mut s| s.query_row([job.id], |r| r.get(0)))
        .map_err(|e| db_err("检查前台索引任务失败", e))?;
    if higher {
        c.execute(
            "UPDATE indexing_jobs SET state='queued' WHERE id=?1 AND owner=?2 AND state='running'",
            params![job.id, job.owner],
        )
        .map_err(|e| db_err("保存后台索引进度失败", e))?;
    }
    Ok(higher)
}

pub(crate) fn postpone_probe(db: &Db, job: &Job, delay_ms: i64) -> Result<(), ApiError> {
    db.transaction(|c| {
        ensure_owner(c, job)?;
        c.execute(
            "UPDATE index_generations SET state='retired' WHERE generation=?1",
            [job.generation],
        )
        .map_err(|e| db_err("撤销核对代次失败", e))?;
        c.execute(
            "UPDATE indexing_jobs SET state='queued',owner=NULL,
            ready_at_ms=CAST(unixepoch('subsec')*1000 AS INTEGER)+?2 WHERE id=?1",
            params![job.id, delay_ms],
        )
        .map_err(|e| db_err("延后核对失败", e))?;
        c.execute(
            "UPDATE documents SET text_state='pending' WHERE id=?1 AND active_gen IS NULL",
            [job.document_id],
        )
        .map_err(|e| db_err("更新核对状态失败", e))?;
        Ok(())
    })
}

/// A failed attempt never changes a same-source active_gen. Only the terminal
/// transition is visible to the event stream.
pub(crate) fn fail(db: &Db, job: &Job, err: &ApiError) -> Result<(), ApiError> {
    // An offline root can stay unavailable for days. Probe the directory
    // outside the writer and leave a durable deadline instead of burning all
    // retries in the same worker loop. Other ready jobs remain eligible.
    let offline = err.code == ApiErrorCode::Io
        && job
            .path
            .parent()
            .is_some_and(|dir| std::fs::read_dir(dir).is_err());
    db.transaction(|c| {
        if !owns(c,job)? {
            // A canceled, superseded or already published task must stay terminal.
            // If only the source snapshot stopped matching, revoke this exact owner.
            let held: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM indexing_jobs WHERE id=?1 AND owner=?2 AND state='running')",
                params![job.id,job.owner],|r|r.get(0),
            ).map_err(|e|db_err("检查过期索引失败",e))?;
            if held { cancel_in(c,job.id)?; }
            return Ok(());
        }
        c.execute("UPDATE index_generations SET state='retired' WHERE generation=?1",
            [job.generation]).map_err(|e|db_err("丢弃候选索引失败",e))?;
        let retry = offline || err.code == ApiErrorCode::Canceled || (err.retriable && job.attempts < MAX_RETRIES);
        if retry {
            c.execute(
                "UPDATE indexing_jobs SET state='queued',owner=NULL,
                   attempts=CASE WHEN ?3 THEN MAX(attempts,1) ELSE attempts+?1 END,
                   ready_at_ms=CASE WHEN ?3 THEN CAST(unixepoch('subsec')*1000 AS INTEGER)+60000
                                    ELSE ready_at_ms END WHERE id=?2",
                params![i64::from(err.code!=ApiErrorCode::Canceled),job.id,offline],
            ).map_err(|e| db_err("重排索引任务失败",e))?;
            if offline {
                // If the missing parent is the root itself, avoid a metadata
                // open per book on a disconnected drive. Probe at most the
                // next 63 live IDs, never scan a whole queue under the writer.
                let parent=job.path.parent().unwrap().to_string_lossy().replace('\\',"/");
                c.execute("UPDATE indexing_jobs SET ready_at_ms=MAX(ready_at_ms,
                             CAST(unixepoch('subsec')*1000 AS INTEGER)+60000)
                           WHERE state='queued' AND id IN (
                             SELECT next.job_id FROM (
                               SELECT job_id,root_id FROM job_sources
                               WHERE job_id>?1 ORDER BY job_id LIMIT 63
                             ) next JOIN job_sources own ON own.job_id=?1 AND own.root_id=next.root_id
                             WHERE replace(own.root_path,char(92),'/')=?2
                           )",params![job.id,parent]).map_err(|e|db_err("延后离线卷任务失败",e))?;
            }
        } else {
            c.execute(
                "UPDATE indexing_jobs SET state='failed',owner=NULL,error_code=?1,error_msg=?2,
                 finished_at=?3 WHERE id=?4",
                params![err.code.as_str(),err.message,now_utc(),job.id],
            ).map_err(|e|db_err("记录索引失败状态失败",e))?;
        }
        c.execute(
            "UPDATE documents SET text_state=CASE WHEN ?1 THEN 'pending' ELSE 'failed' END,
              index_error_code=?2,index_error_msg=?3,updated_at=?4 WHERE id=?5 AND active_gen IS NULL",
            params![retry,err.code.as_str(),err.message,now_utc(),job.document_id],
        ).map_err(|e|db_err("更新文档失败状态失败",e))?;
        Ok(())
    })
}

pub(crate) fn collect_retired(db: &Db) -> Result<bool, ApiError> {
    db.transaction(|c| {
        let target = c
            .query_row(
                "SELECT document_id,generation FROM index_generations WHERE state='retired'
             ORDER BY generation LIMIT 1",
                [],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .optional()
            .map_err(|e| db_err("查询过期代次失败", e))?;
        let Some((doc, generation)) = target else {
            return Ok(false);
        };
        let removed = c
            .execute(
                "DELETE FROM page_text WHERE id IN (
             SELECT id FROM page_text WHERE document_id=?1 AND generation=?2 LIMIT ?3)",
                params![doc, generation, GC_PAGES],
            )
            .map_err(|e| db_err("清理过期页面失败", e))?;
        if removed < GC_PAGES as usize {
            c.execute(
                "DELETE FROM index_generations WHERE generation=?1 AND state='retired'",
                [generation],
            )
            .map_err(|e| db_err("清理过期代次失败", e))?;
        }
        Ok(true)
    })
}

pub(crate) fn status(
    c: &Connection,
    worker_owner: IndexWorkerOwner,
    paused: bool,
    manual_paused: bool,
    current: Option<IndexCurrentDto>,
) -> Result<IndexStatusDto, ApiError> {
    let local = worker_owner == IndexWorkerOwner::Local;
    c.query_row(
        "SELECT (SELECT COUNT(*) FROM indexing_jobs WHERE state='queued'),
                (SELECT COUNT(*) FROM indexing_jobs WHERE state='running'),
                COUNT(*) FILTER(WHERE text_state='indexed'),
                COUNT(*) FILTER(WHERE text_state IN ('pending','indexing')),
                COUNT(*) FILTER(WHERE text_state='failed'),
                COUNT(*) FILTER(WHERE text_state='no_text')
         FROM documents WHERE deleted_at IS NULL",
        [],
        |r| {
            let running = r.get(1)?;
            Ok(IndexStatusDto {
                worker_owner,
                paused: local && paused,
                manual_paused: local && manual_paused,
                workers: i64::from(worker_owner != IndexWorkerOwner::Starting),
                queued: r.get(0)?,
                running,
                documents_indexed: r.get(2)?,
                documents_pending: r.get(3)?,
                documents_failed: r.get(4)?,
                documents_no_text: r.get(5)?,
                current: if local && running > 0 { current } else { None },
            })
        },
    )
    .map_err(|e| db_err("读取索引进度失败", e))
}

pub(crate) fn take_events(db: &Db) -> Result<Vec<IndexJobFinishedEvent>, ApiError> {
    db.transaction(|c| {
        let mut stmt = c.prepare(
            "DELETE FROM job_events WHERE job_id IN (SELECT job_id FROM job_events ORDER BY job_id LIMIT 64)
             RETURNING job_id,document_id,state,error_code,error_msg"
        ).map_err(|e|db_err("准备读取索引事件失败",e))?;
        let rows = stmt.query_map([],|r| {
            let state = match r.get::<_,String>(2)?.as_str() {
                "done"=>JobFinishState::Done,
                "canceled"=>JobFinishState::Canceled,
                _=>JobFinishState::Failed,
            };
            let error = match r.get::<_,Option<String>>(3)? {
                None=>None,
                Some(code)=>Some(ApiError::new(
                    serde_json::from_value(serde_json::Value::String(code)).unwrap_or(ApiErrorCode::Internal),
                    r.get::<_,Option<String>>(4)?.unwrap_or_default(),false,
                )),
            };
            Ok(IndexJobFinishedEvent {job_id:r.get(0)?,document_id:r.get(1)?,state,error})
        }).map_err(|e|db_err("查询索引事件失败",e))?;
        rows.collect::<Result<_,_>>().map_err(|e|db_err("读取索引事件失败",e))
    })
}
