//! The worker may observe a rename before notify's debounce expires. Exercise
//! both orders without depending on a watcher thread or a wall-clock sleep.
use std::{
    fs,
    path::PathBuf,
    time::{Duration, SystemTime},
};

use super::{gates, pdf, queue, scalar, store, Db, IndexService, LopdfExtractor, SqlRepos, PAGES};
use crate::{
    contracts::dto::{ProgressDto, ReadMode},
    db::repo::{BookmarkRepo, LibraryRootRepo, ProgressRepo},
    library::scan::scan_root_with_now,
};

struct Sandbox(PathBuf);

impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).expect("remove isolated test data");
    }
}

fn fixture() -> (Sandbox, Db, i64, PathBuf, i64, i64) {
    let stamp = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = Sandbox(
        std::env::temp_dir().join(format!("legere-offline-{}-{stamp}", std::process::id())),
    );
    let path = base.0.join("books");
    fs::create_dir_all(&path).unwrap();
    let db = Db::open(&base.0.join("isolated.db")).unwrap();
    let root = db
        .transaction(|c| SqlRepos.add(c, &path.to_string_lossy().replace('\\', "/"), "test"))
        .unwrap()
        .id;
    for (name, text) in [("a.pdf", "alpha"), ("b.pdf", "bravo")] {
        let p = path.join(name);
        pdf(&p, text);
        fs::OpenOptions::new()
            .write(true)
            .open(p)
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(90))
            .unwrap();
    }
    assert_eq!(
        scan_root_with_now(&db, root, &path, i64::MAX)
            .unwrap()
            .added,
        2
    );
    let mark = |name: &str, page| {
        db.transaction(|c| {
            let id = c
                .query_row("SELECT id FROM documents WHERE file_name=?1", [name], |r| {
                    r.get(0)
                })
                .unwrap();
            SqlRepos.create(c, id, page, name, None, None)?;
            SqlRepos.upsert(
                c,
                &ProgressDto {
                    document_id: id,
                    page_no: page,
                    scroll_ratio: 0.25,
                    zoom: 1.5,
                    mode: ReadMode::Continuous,
                    updated_at: "2026-12-16T00:00:00Z".to_owned(),
                },
            )?;
            Ok(id)
        })
        .unwrap()
    };
    let a = mark("a.pdf", 7);
    let b = mark("b.pdf", 13);
    queue(&db, a, 0);
    (base, db, root, path, a, b)
}

fn check(db: &Db, id: i64, original: &str, expected: &str, page: i64) {
    db.with_read(|c| {
        let name: Option<String> = c
            .query_row(
                "SELECT file_name FROM documents WHERE id=?1 AND deleted_at IS NULL",
                [id],
                |r| r.get(0),
            )
            .ok();
        assert_eq!(name.as_deref(), Some(expected));
        let marks = BookmarkRepo::list(&SqlRepos, c, id)?;
        assert_eq!(marks.len(), 1);
        assert_eq!(
            (marks[0].title.as_str(), marks[0].page_no),
            (original, page)
        );
        assert_eq!(ProgressRepo::get(&SqlRepos, c, id)?.unwrap().page_no, page);
        Ok(())
    })
    .unwrap();
}

fn due(db: &Db) {
    db.transaction(|c| {
        c.execute(
            "UPDATE indexing_jobs SET ready_at_ms=0 WHERE state='queued'",
            [],
        )
        .unwrap();
        Ok(())
    })
    .unwrap();
}

fn finish(db: &Db, books: i64) {
    let worker = IndexService::new();
    for _ in 0..20 {
        if !worker.tick(db, None).unwrap() {
            break;
        }
    }
    assert_eq!(
        scalar(
            db,
            "SELECT COUNT(*) FROM indexing_jobs WHERE state IN ('queued','running')"
        ),
        0
    );
    assert_eq!(
        scalar(
            db,
            "SELECT COUNT(*) FROM documents WHERE deleted_at IS NULL AND text_state='indexed'"
        ),
        books
    );
    assert_eq!(scalar(db, "SELECT COUNT(*) FROM page_text"), books * PAGES);
    assert_eq!(scalar(db, "SELECT COUNT(*) FROM page_fts"), books * PAGES);
}

#[test]
fn extreme_clock_skew_cannot_park_a_reindex_or_move_probe_until_tomorrow() {
    use crate::library::scan::clock_ms;

    for replace in [false, true] {
        let (_base, db, _root, dir, a, _) = fixture();
        let path = dir.join("a.pdf");
        if replace {
            fs::rename(&path, path.with_extension("previous")).unwrap();
            pdf(&path, "replacement");
        }
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(SystemTime::now() + Duration::from_secs(86_400))
            .unwrap();
        let before = clock_ms();
        assert!(IndexService::new().tick(&db, None).unwrap());
        let after = clock_ms();
        let due = scalar(
            &db,
            "SELECT ready_at_ms FROM indexing_jobs WHERE priority=0 AND state='queued'",
        );
        assert!((before + 2000..=after + 2000).contains(&due), "due={due}");
        check(&db, a, "a.pdf", "a.pdf", 7);
    }
}

#[test]
fn a_due_move_probe_does_not_bypass_another_replacement_with_a_future_mtime() {
    use crate::library::scan::{scan_checked, settle_deadline};

    let (_base, db, root, dir, a, _) = fixture();
    let path = dir.join("a.pdf");
    fs::rename(&path, path.with_extension("original")).unwrap();
    pdf(&path, "replacement");
    let future = SystemTime::now() + Duration::from_secs(86_400);
    let stamp = || {
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(future)
            .unwrap();
    };
    stamp();
    assert!(IndexService::new().tick(&db, None).unwrap());
    due(&db);
    let job = store::claim(&db).unwrap().unwrap();
    assert!(job.recheck.is_some());

    // While the corrected deadline is pending another object takes this
    // path, retaining both the observed length and the write timestamp.
    let previous = path.with_extension("previous");
    fs::rename(&path, &previous).unwrap();
    fs::copy(&previous, &path).unwrap();
    stamp();
    let scan = |now| scan_checked(&db, root, &dir, now, Some(&job), |_| {}).unwrap();
    // The clock has moved inside the normal skew window since the first probe.
    for ahead in [299_999, 120_000] {
        let now = job.mtime - ahead;
        assert_eq!(settle_deadline(job.mtime, now), job.mtime + 2000);
        let waiting = scan(now);
        assert_eq!((waiting.updated, waiting.settling), (0, 1));
        assert!(waiting.changed_ids.is_empty());
    }
    assert_eq!(scan(job.mtime + 2000).changed_ids, vec![a]);
    check(&db, a, "a.pdf", "a.pdf", 7);
}

#[test]
fn rename_before_publication_keeps_the_original_book() {
    let (_base, db, root, path, a, b) = fixture();
    let p = path.clone();
    gates::install(move |stage| {
        if stage == "before_publish" {
            fs::rename(p.join("a.pdf"), p.join("c.pdf")).unwrap();
        }
    });
    IndexService::new().tick(&db, None).unwrap();
    gates::install(|_| {});
    assert_eq!(
        scalar(
            &db,
            "SELECT COUNT(*) FROM index_generations WHERE state='published'"
        ),
        0
    );
    scan_root_with_now(&db, root, &path, i64::MAX).unwrap();
    check(&db, a, "a.pdf", "c.pdf", 7);
    check(&db, b, "b.pdf", "b.pdf", 13);
    finish(&db, 2);
}

#[test]
fn swap_before_watcher_or_after_restart_keeps_both_books() {
    for watcher in [true, false] {
        let (_base, db, root, path, a, b) = fixture();
        let job = store::claim(&db).unwrap().unwrap();
        fs::rename(path.join("a.pdf"), path.join("temp")).unwrap();
        fs::rename(path.join("b.pdf"), path.join("a.pdf")).unwrap();
        fs::rename(path.join("temp"), path.join("b.pdf")).unwrap();
        IndexService::new()
            .execute(&db, &job, &LopdfExtractor, None)
            .unwrap();
        let database = db.path().to_owned();
        drop(db);
        let db = Db::open(&database).unwrap();
        store::recover(&db).unwrap();
        if watcher {
            scan_root_with_now(&db, root, &path, i64::MAX).unwrap();
        }
        due(&db);
        finish(&db, 2);
        check(&db, a, "a.pdf", "b.pdf", 7);
        check(&db, b, "b.pdf", "a.pdf", 13);
    }
}

#[test]
fn offline_root_defers_retries_and_recovers_without_a_watcher() {
    let (base, db, _root, path, a, b) = fixture();
    let offline = base.0.join("offline");
    fs::rename(&path, &offline).unwrap();
    let worker = IndexService::new();
    for _ in 0..6 {
        for _ in 0..12 {
            if !worker.tick(&db, None).unwrap() {
                break;
            }
        }
        assert_eq!(worker.status(&db).unwrap().queued, 2);
        assert_eq!(
            scalar(
                &db,
                "SELECT COUNT(*) FROM indexing_jobs WHERE state='queued' AND ready_at_ms>0"
            ),
            2
        );
        assert!(store::take_events(&db).unwrap().is_empty());
        due(&db);
    }
    fs::rename(offline, &path).unwrap();
    let database = db.path().to_owned();
    drop(db);
    let db = Db::open(&database).unwrap();
    store::recover(&db).unwrap();
    finish(&db, 2);
    check(&db, a, "a.pdf", "a.pdf", 7);
    check(&db, b, "b.pdf", "b.pdf", 13);
}

#[test]
fn root_removed_during_a_stale_claim_cannot_be_recreated() {
    let (_base, db, root, path, _, _) = fixture();
    let job = store::claim(&db).unwrap().unwrap();
    fs::rename(path.join("a.pdf"), path.join("c.pdf")).unwrap();
    db.transaction(|c| SqlRepos.remove(c, root)).unwrap();
    IndexService::new()
        .execute(&db, &job, &LopdfExtractor, None)
        .unwrap();
    store::recover(&db).unwrap();
    finish(&db, 0);
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM library_roots"), 0);
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM documents"), 0);
    assert!(path.join("c.pdf").is_file());
}

#[test]
fn one_fallback_scan_resolves_a_burst_and_a_reused_filename() {
    use std::{cell::Cell, rc::Rc};
    let (_base, db, _root, path, a, b) = fixture();
    fs::rename(path.join("a.pdf"), path.join("c.pdf")).unwrap();
    fs::rename(path.join("b.pdf"), path.join("d.pdf")).unwrap();
    let worker = IndexService::new();
    assert!(worker.tick(&db, None).unwrap());
    assert!(worker.tick(&db, None).unwrap());
    assert_eq!(
        scalar(
            &db,
            "SELECT COUNT(*) FROM indexing_jobs WHERE state='queued' AND kind='meta'"
        ),
        2
    );
    pdf(&path.join("a.pdf"), "different");
    fs::OpenOptions::new()
        .write(true)
        .open(path.join("a.pdf"))
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(30))
        .unwrap();
    let count = Rc::new(Cell::new(0));
    let observed = count.clone();
    gates::install(move |stage| {
        if stage == "source_recheck" {
            observed.set(observed.get() + 1);
        }
    });
    due(&db);
    finish(&db, 3);
    gates::install(|_| {});
    assert_eq!(count.get(), 1);
    check(&db, a, "a.pdf", "c.pdf", 7);
    check(&db, b, "b.pdf", "d.pdf", 13);
    assert_eq!(scalar(&db,"SELECT COUNT(*) FROM bookmarks b JOIN documents d ON d.id=b.document_id WHERE d.file_name='a.pdf'"),0);
    assert_eq!(scalar(&db,"SELECT COUNT(*) FROM reading_progress p JOIN documents d ON d.id=p.document_id WHERE d.file_name='a.pdf'"),0);
}

#[test]
fn pending_probe_survives_shutdown_but_cannot_revive_a_removed_root() {
    let (_base, db, root, path, _, _) = fixture();
    fs::rename(path.join("a.pdf"), path.join("c.pdf")).unwrap();
    let worker = IndexService::new();
    assert!(worker.tick(&db, None).unwrap());
    due(&db);
    let job = store::claim(&db).unwrap().unwrap();
    assert!(job.recheck.is_some());
    worker.shutdown();
    worker.execute(&db, &job, &LopdfExtractor, None).unwrap();
    store::recover(&db).unwrap();
    let pending = store::claim(&db).unwrap().unwrap();
    assert!(pending.recheck.is_some());
    db.transaction(|c| SqlRepos.remove(c, root)).unwrap();
    IndexService::new()
        .execute(&db, &pending, &LopdfExtractor, None)
        .unwrap();
    finish(&db, 0);
    assert_eq!(scalar(&db, "SELECT COUNT(*) FROM documents"), 0);
    assert!(path.join("c.pdf").is_file());
}
