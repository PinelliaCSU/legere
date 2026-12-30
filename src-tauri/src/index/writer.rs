//! Prepare one bounded batch outside SQLite, then publish a complete snapshot.
//! The only write transactions here are source invalidation, a batch, or pointer swap.
use std::{
    fs::{File, OpenOptions},
    io,
    time::Instant,
};

use rusqlite::params;

use crate::{
    db::{
        db_err, io_err, now_utc,
        repo::{insert_index_page, set_file_identity, DocumentRepo, SqlRepos},
        Db,
    },
    error::{ApiError, ApiErrorCode},
    jobs::store::{canceled, enqueue, ensure_owner, yield_if_needed, Job},
    library::scan::{clock_ms, settle_deadline},
};

use super::{
    extract::{looks_like_text, DocMeta, PageEvent, TextExtractor},
    segment::build_seg_text,
    source::{stable_file_key, FileVersion},
};

const MAX_PAGES: i64 = 8;
const MAX_BYTES: usize = 1024 * 1024;

struct Prepared {
    page: i64,
    raw: String,
    chars: i64,
    segmented: String,
}

struct Batch {
    committed: i64,
    pending: i64,
    total: i64,
    rows: Vec<Prepared>,
    bytes: usize,
}

impl Batch {
    fn flush(&mut self, db: &Db, job: &Job) -> Result<(), ApiError> {
        if self.pending == 0 {
            return Ok(());
        }
        let through = self.committed + self.pending;
        let started = Instant::now();
        let preempted=db.transaction(|c| {
            ensure_owner(c,job)?;
            let changed=c.execute(
                "UPDATE index_generations SET processed_pages=?1,indexed_pages=indexed_pages+?2,total_pages=?3
                 WHERE generation=?4 AND owner=?5 AND state='building' AND processed_pages=?6
                 AND (total_pages IS NULL OR total_pages=?3)",
                params![through,self.rows.len() as i64,self.total,job.generation,job.owner,self.committed],
            ).map_err(|e|db_err("更新索引进度失败",e))?;
            if changed!=1 { return Err(canceled()); }
            for row in &self.rows {
                insert_index_page(c,job.document_id,job.generation,row.page,&row.raw,row.chars,&row.segmented)?;
            }
            #[cfg(test)]
            crate::jobs::gates::reach("batch");
            if through<self.total {yield_if_needed(c,job)} else {Ok(false)}
        })?;
        tracing::debug!(
            job_id = job.id,
            pages = self.pending,
            through,
            bytes = self.bytes,
            oversized = self.bytes > MAX_BYTES,
            elapsed_us = started.elapsed().as_micros() as u64,
            "index.batch"
        );
        self.committed = through;
        self.rows.clear();
        self.pending = 0;
        self.bytes = 0;
        #[cfg(test)]
        crate::jobs::gates::reach("committed");
        if preempted {
            Err(canceled())
        } else {
            Ok(())
        }
    }
}

/// A missing path or a new object at that path can be a rename or a swap.
/// Revoke the old generation now, but leave the original native identity
/// intact until a scanner can associate both ends of the move. The deadline
/// survives process exits. A normal watcher scan supersedes the probe.
fn schedule_recheck(db: &Db, job: &Job, observed: Option<&FileVersion>) -> Result<(), ApiError> {
    let now = clock_ms();
    let (size, mtime, due) = match observed {
        Some(v) => (v.size, v.mtime, settle_deadline(v.mtime, now)),
        None => (job.size, job.mtime, now.saturating_add(2000)),
    };
    db.transaction(|c| {
        ensure_owner(c, job)?;
        c.execute(
            "UPDATE documents SET source_rev=source_rev+1,active_gen=NULL,text_state='pending',
                size_bytes=?2,mtime_ms=?3,updated_at=?4 WHERE id=?1",
            params![job.document_id, size, mtime, now_utc()],
        )
        .map_err(|e| db_err("撤销旧路径的索引失败", e))?;
        let next = enqueue(c, job.document_id, job.priority)?;
        let due = if job.recheck.is_some() {
            due.max(now.saturating_add(2000))
        } else {
            due
        };
        c.execute(
            "UPDATE indexing_jobs SET kind='meta',ready_at_ms=?1 WHERE id=?2 AND state='queued'",
            params![due, next],
        )
        .map_err(|e| db_err("安排文献移动核对失败", e))?;
        Ok(())
    })
}

/// Read from a verified handle. For the short final publication on Windows,
/// disallow a replace/write between the last identity check and pointer swap.
fn open_verified(
    db: &Db,
    job: &Job,
    original: Option<&FileVersion>,
    invalidate: &impl Fn(i64),
) -> Result<(File, FileVersion), ApiError> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    if original.is_some() {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(windows::Win32::Storage::FileSystem::FILE_SHARE_READ.0);
    }
    let file = match options.open(&job.path) {
        Ok(file) => file,
        // A disconnected drive or an unreadable subtree is not a deletion.
        Err(err)
            if err.kind() == io::ErrorKind::NotFound
                && job
                    .path
                    .parent()
                    .is_some_and(|dir| std::fs::read_dir(dir).is_ok()) =>
        {
            schedule_recheck(db, job, None)?;
            invalidate(job.document_id);
            return Err(canceled());
        }
        Err(err) => return Err(io_err("打开索引源文件失败", err)),
    };
    let version = FileVersion::read(&file).map_err(|e| io_err("读取索引源身份失败", e))?;
    let prior = original
        .map(|v| v.identity.as_str())
        .or(job.identity.as_deref());
    if prior.is_some_and(|id| stable_file_key(id) != stable_file_key(&version.identity)) {
        schedule_recheck(db, job, Some(&version))?;
        invalidate(job.document_id);
        return Err(canceled());
    }
    if version.size != job.size
        || version.mtime != job.mtime
        || job
            .identity
            .as_ref()
            .is_some_and(|v| v != &version.identity)
        || original.is_some_and(|v| v != &version)
    {
        db.transaction(|c| {
            ensure_owner(c, job)?;
            SqlRepos.update_facts(c, job.document_id, version.size, version.mtime)?;
            set_file_identity(c, job.document_id, &version.identity)?;
            let next = enqueue(c, job.document_id, job.priority)?;
            // A writer may still be appending to this file before the watcher
            // gets the event. Leave the job durable but skip it until stable.
            c.execute(
                "UPDATE indexing_jobs SET ready_at_ms=?1 WHERE id=?2 AND state='queued'",
                params![settle_deadline(version.mtime, clock_ms()), next],
            )
            .map_err(|e| db_err("安排未稳定文件复查失败", e))?;
            Ok(())
        })?;
        invalidate(job.document_id);
        return Err(canceled());
    }
    if original.is_none() && job.identity.is_none() {
        // Legacy v1 documents acquire the native identity on their first verified open.
        db.transaction(|c| {
            ensure_owner(c, job)?;
            let changed = c
                .execute(
                    "UPDATE documents SET file_identity=?1 WHERE id=?2
                 AND (file_identity IS NULL OR file_identity=?1)",
                    params![version.identity, job.document_id],
                )
                .map_err(|e| db_err("记录旧文档身份失败", e))?;
            if changed != 1 {
                return Err(canceled());
            }
            c.execute(
                "UPDATE job_sources SET file_identity=?1 WHERE job_id=?2",
                params![version.identity, job.id],
            )
            .map_err(|e| db_err("记录任务身份失败", e))?;
            Ok(())
        })?;
    }
    Ok((file, version))
}

pub(crate) fn index_document(
    db: &Db,
    job: &Job,
    extractor: &dyn TextExtractor,
    mut check: impl FnMut(i64, i64) -> Result<(), ApiError>,
    invalidate: impl Fn(i64),
) -> Result<(), ApiError> {
    let mut batch = Batch {
        committed: job.processed,
        pending: 0,
        total: 0,
        rows: Vec::with_capacity(MAX_PAGES as usize),
        bytes: 0,
    };
    check(batch.committed, 0)?;
    let (mut file, version) = open_verified(db, job, None, &invalidate)?;
    check(batch.committed, 0)?;
    let result = extractor.extract(&mut file, job.processed, &mut |event| {
        match event {
            PageEvent::Opened(total) => {
                batch.total = total;
                check(batch.committed, total)?;
            }
            PageEvent::BeforePage => check(batch.committed + batch.pending, batch.total)?,
            PageEvent::Decoded(page) => {
                if page.page_no != batch.committed + batch.pending + 1 || page.page_no > batch.total
                {
                    return Err(ApiError::new(
                        ApiErrorCode::PdfCorrupt,
                        "PDF 页面不完整",
                        false,
                    ));
                }
                check(page.page_no - 1, batch.total)?;
                let readable = if crate::library::is_text(&job.path) {
                    page.text.chars().any(char::is_alphanumeric)
                } else {
                    looks_like_text(&page.text)
                };
                if readable {
                    #[cfg(test)]
                    crate::jobs::gates::reach("segment");
                    check(page.page_no - 1, batch.total)?;
                    let started = Instant::now();
                    let segmented = build_seg_text(&page.text);
                    tracing::debug!(
                        elapsed_us = started.elapsed().as_micros() as u64,
                        "index.segment"
                    );
                    let bytes = page.text.len().saturating_add(segmented.len());
                    let chars = page.text.chars().count() as i64;
                    check(page.page_no - 1, batch.total)?;
                    if batch.pending > 0 && batch.bytes.saturating_add(bytes) > MAX_BYTES {
                        batch.flush(db, job)?;
                        check(batch.committed, batch.total)?;
                    }
                    batch.bytes += bytes;
                    batch.rows.push(Prepared {
                        page: page.page_no,
                        raw: page.text,
                        chars,
                        segmented,
                    });
                }
                batch.pending += 1;
                if batch.pending >= MAX_PAGES || batch.bytes >= MAX_BYTES {
                    check(page.page_no, batch.total)?;
                    batch.flush(db, job)?;
                }
            }
        }
        Ok(())
    });
    drop(file);
    let meta = match result {
        Ok(meta) => meta,
        Err(err) => {
            // A truncated read may have been caused by a source replacement.
            // Revoke its stale visible version even when decoding did not finish.
            if matches!(
                err.code,
                ApiErrorCode::PdfCorrupt | ApiErrorCode::PdfEncrypted | ApiErrorCode::Io
            ) {
                open_verified(db, job, Some(&version), &invalidate)?;
            }
            return Err(err);
        }
    };
    check(batch.committed + batch.pending, batch.total)?;
    if batch.total <= 0
        || batch.total != meta.page_count
        || batch.committed + batch.pending != batch.total
    {
        return Err(ApiError::new(
            ApiErrorCode::PdfCorrupt,
            "PDF 页面不完整",
            false,
        ));
    }
    batch.flush(db, job)?;
    #[cfg(test)]
    crate::jobs::gates::reach("before_publish");
    check(batch.committed, batch.total)?;
    let (_guard, _) = open_verified(db, job, Some(&version), &invalidate)?;
    publish(db, job, &meta)?;
    #[cfg(test)]
    crate::jobs::gates::reach("published");
    Ok(())
}

fn publish(db: &Db, job: &Job, meta: &DocMeta) -> Result<(), ApiError> {
    db.transaction(|c| {
        ensure_owner(c, job)?;
        let indexed: i64 = c
            .query_row(
                "UPDATE index_generations SET state='published'
             WHERE generation=?1 AND owner=?2 AND state='building'
             AND processed_pages=total_pages AND total_pages=?3 RETURNING indexed_pages",
                params![job.generation, job.owner, meta.page_count],
                |r| r.get(0),
            )
            .map_err(|e| db_err("校验代次完整性失败", e))?;
        let text_state = if indexed == 0 { "no_text" } else { "indexed" };
        let changed = c
            .execute(
                "UPDATE documents SET active_gen=?1,page_count=?2,meta_state='ok',text_state=?3,
                index_error_code=NULL,index_error_msg=NULL,updated_at=?4,
                pdf_title=COALESCE(?5,pdf_title),pdf_author=COALESCE(?6,pdf_author),
                pdf_subject=COALESCE(?7,pdf_subject),pdf_keywords=COALESCE(?8,pdf_keywords),
                pdf_producer=COALESCE(?9,pdf_producer),pdf_creator=COALESCE(?10,pdf_creator),
                pdf_creation_date=COALESCE(?11,pdf_creation_date)
             WHERE id=?12 AND source_rev=?13 AND deleted_at IS NULL",
                params![
                    job.generation,
                    meta.page_count,
                    text_state,
                    now_utc(),
                    meta.title,
                    meta.author,
                    meta.subject,
                    meta.keywords,
                    meta.producer,
                    meta.creator,
                    meta.creation_date,
                    job.document_id,
                    job.source_rev
                ],
            )
            .map_err(|e| db_err("切换可见索引失败", e))?;
        if changed != 1 {
            return Err(canceled());
        }
        c.execute(
            "UPDATE index_generations SET state='retired'
             WHERE document_id=?1 AND state='published' AND generation<>?2",
            params![job.document_id, job.generation],
        )
        .map_err(|e| db_err("标记过期代次失败", e))?;
        let changed = c
            .execute(
                "UPDATE indexing_jobs SET state='done',owner=NULL,finished_at=?1
             WHERE id=?2 AND owner=?3 AND state='running'",
                params![now_utc(), job.id, job.owner],
            )
            .map_err(|e| db_err("提交索引终态失败", e))?;
        if changed != 1 {
            return Err(canceled());
        }
        #[cfg(test)]
        crate::jobs::gates::reach("publishing");
        Ok(())
    })
}
