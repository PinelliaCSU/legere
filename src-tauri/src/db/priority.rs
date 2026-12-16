//! Windows scheduling for the dedicated index thread. A preempted lock owner
//! can stall an otherwise idle foreground writer under heavy CPU contention.
use std::{cell::Cell, marker::PhantomData};

use windows::Win32::System::Threading::{
    GetCurrentThread, GetThreadPriority, SetThreadPriority, THREAD_PRIORITY,
    THREAD_PRIORITY_BELOW_NORMAL, THREAD_PRIORITY_NORMAL,
};

thread_local! {
    // Set only by the dedicated worker. Const TLS and the zero-sized guard
    // allocate no heap memory and never inspect a shared IPC thread's priority.
    static BACKGROUND: Cell<bool> = const {Cell::new(false)};
}

fn current_priority() -> i32 {
    // SAFETY: this pseudo-handle is valid for this thread and does not escape.
    unsafe { GetThreadPriority(GetCurrentThread()) }
}

fn set(priority: THREAD_PRIORITY) -> windows::core::Result<()> {
    // SAFETY: only the calling thread can be changed by this operation.
    unsafe { SetThreadPriority(GetCurrentThread(), priority) }
}

pub(crate) fn enter_index_worker() {
    // Keep an unexpected scheduler policy intact, including query failures.
    if current_priority() != THREAD_PRIORITY_NORMAL.0 {
        return;
    }
    match set(THREAD_PRIORITY_BELOW_NORMAL) {
        Ok(()) => BACKGROUND.set(true),
        Err(error) => tracing::warn!(?error, "无法降低索引线程优先级"),
    }
}

// !Send and !Sync. Only the thread which acquired this guard may restore it.
pub(super) struct WriterPriority(PhantomData<*mut ()>);

pub(super) fn writer_scope() -> Option<WriterPriority> {
    if !BACKGROUND
        .try_with(|flag| flag.replace(false))
        .unwrap_or(false)
    {
        return None;
    }
    // Never exceed ordinary thread priority. On failure keep the current
    // policy and disable further adjustments instead of retrying in a hot loop.
    match set(THREAD_PRIORITY_NORMAL) {
        Ok(()) => Some(WriterPriority(PhantomData)),
        Err(error) => {
            tracing::warn!(?error, "无法为索引写入临时恢复普通优先级");
            None
        }
    }
}

impl Drop for WriterPriority {
    fn drop(&mut self) {
        match set(THREAD_PRIORITY_BELOW_NORMAL) {
            Ok(()) => {
                let _ = BACKGROUND.try_with(|flag| flag.set(true));
            }
            Err(error) => tracing::warn!(?error, "无法恢复索引线程的后台优先级"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::Db, error::ApiError};
    use std::panic::{catch_unwind, AssertUnwindSafe};

    #[test]
    fn only_the_dedicated_worker_changes_priority_and_restores_on_every_exit() {
        let path = super::super::tests::temp_db_path("priority");
        let db = Db::open(&path).unwrap();
        let original = current_priority();
        assert!(writer_scope().is_none());
        assert_eq!(current_priority(), original);
        std::thread::spawn(move || {
            assert_eq!(current_priority(), THREAD_PRIORITY_NORMAL.0);
            enter_index_worker();
            assert_eq!(current_priority(), THREAD_PRIORITY_BELOW_NORMAL.0);
            db.with_write(|_| {
                assert_eq!(current_priority(), THREAD_PRIORITY_NORMAL.0);
                assert!(writer_scope().is_none());
                Ok(())
            })
            .unwrap();
            assert_eq!(current_priority(), THREAD_PRIORITY_BELOW_NORMAL.0);
            let result: Result<(), _> = db.transaction(|_| {
                assert_eq!(current_priority(), THREAD_PRIORITY_NORMAL.0);
                Err(ApiError::internal("injected rollback"))
            });
            assert!(result.is_err());
            assert_eq!(current_priority(), THREAD_PRIORITY_BELOW_NORMAL.0);
            let panic = catch_unwind(AssertUnwindSafe(|| {
                let _ = db.with_write(|_| -> Result<(), ApiError> {
                    assert_eq!(current_priority(), THREAD_PRIORITY_NORMAL.0);
                    panic!("injected writer unwind")
                });
            }));
            assert!(panic.is_err());
            assert_eq!(current_priority(), THREAD_PRIORITY_BELOW_NORMAL.0);
            assert!(db.with_write(|_| Ok(())).is_err());
            assert_eq!(current_priority(), THREAD_PRIORITY_BELOW_NORMAL.0);
        })
        .join()
        .unwrap();
        assert_eq!(current_priority(), original);
    }
}
