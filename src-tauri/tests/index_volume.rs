//! Run one generated fixture per release test process. The driver verifies the
//! PDF hash outside this process so digesting the input cannot set its peak.
//! Set LEGERE_VOLUME_FIXTURES and LEGERE_VOLUME_CASE, then use
//! --test index_volume -- --ignored --nocapture --test-threads=1.
#![cfg(windows)]

use std::{env, ffi::c_void, fs::File, path::PathBuf, time::Instant};

use legere_lib::index::extract::{DocMeta, LopdfExtractor, PageEvent, TextExtractor};
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use windows::Win32::System::Threading::GetCurrentProcess;

// psapi.h PROCESS_MEMORY_COUNTERS. DWORD is 32 bits, SIZE_T follows the
// pointer width. PagefileUsage is process commit charge, not disk traffic.
#[repr(C)]
#[derive(Default)]
struct ProcessMemoryCounters {
    cb: u32,
    page_fault_count: u32,
    peak_working_set_size: usize,
    working_set_size: usize,
    quota_peak_paged_pool_usage: usize,
    quota_paged_pool_usage: usize,
    quota_peak_non_paged_pool_usage: usize,
    quota_non_paged_pool_usage: usize,
    pagefile_usage: usize,
    peak_pagefile_usage: usize,
}

#[link(name = "psapi")]
extern "system" {
    fn GetProcessMemoryInfo(
        process: *mut c_void,
        counters: *mut ProcessMemoryCounters,
        cb: u32,
    ) -> i32;
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    working_set_bytes: usize,
    peak_working_set_bytes: usize,
    pagefile_bytes: usize,
    peak_pagefile_bytes: usize,
}

fn snapshot() -> Snapshot {
    let cb = size_of::<ProcessMemoryCounters>() as u32;
    let mut m = ProcessMemoryCounters {
        cb,
        ..Default::default()
    };
    // SAFETY: GetCurrentProcess returns a borrowed pseudo-handle. The buffer
    // is writable, ABI-compatible and alive throughout the synchronous call.
    let ok = unsafe { GetProcessMemoryInfo(GetCurrentProcess().0, &mut m, cb) };
    assert_ne!(ok, 0, "{}", std::io::Error::last_os_error());
    assert!(m.peak_working_set_size >= m.working_set_size && m.working_set_size > 0);
    assert!(m.peak_pagefile_usage >= m.pagefile_usage && m.pagefile_usage > 0);
    Snapshot {
        working_set_bytes: m.working_set_size,
        peak_working_set_bytes: m.peak_working_set_size,
        pagefile_bytes: m.pagefile_usage,
        peak_pagefile_bytes: m.peak_pagefile_usage,
    }
}

fn meta_hash(meta: &DocMeta) -> String {
    // A fixed-size ordered array preserves missing vs empty values and all
    // field boundaries without persisting document metadata in the report.
    let values = json!([
        meta.page_count,
        meta.title,
        meta.author,
        meta.subject,
        meta.keywords,
        meta.producer,
        meta.creator,
        meta.creation_date
    ]);
    format!("{:x}", Sha256::digest(values.to_string().as_bytes()))
}

#[test]
#[ignore = "requires a fresh process and explicitly selected generated fixtures"]
fn index_volume() {
    let start = snapshot();
    let root = env::var_os("LEGERE_VOLUME_FIXTURES")
        .filter(|path| !path.is_empty())
        .expect("set LEGERE_VOLUME_FIXTURES");
    let case = env::var("LEGERE_VOLUME_CASE").expect("set LEGERE_VOLUME_CASE");
    let (relative, expected, bytes) = match case.as_str() {
        "plates" => ("extra/plates-1200.pdf", 1200, 551_608_801),
        "long" => ("extra/background-12000.pdf", 12000, 44_820_170),
        "raw" => ("extra/raw-35mp.pdf", 1, 35_000_682),
        "mixed" => ("reader/mixed-1200.pdf", 1200, 824_227),
        _ => panic!("expected plates, long, raw or mixed"),
    };
    let path = PathBuf::from(root).join(relative);
    let file_start = Instant::now();
    let mut file = File::open(path).expect("missing synthetic volume fixture");
    let file_open_us = file_start.elapsed().as_micros();
    assert_eq!(file.metadata().unwrap().len(), bytes);

    let (mut opened, mut last_page) = (None, None);
    let (mut pages, mut nonempty, mut chars, mut text_bytes) = (0, 0, 0usize, 0usize);
    let mut decoding = false;
    let mut hash = Sha256::new();
    let begin = Instant::now();
    let meta = LopdfExtractor
        .extract(&mut file, 0, &mut |event| {
            match event {
                PageEvent::Opened(count) => {
                    assert!(opened.is_none());
                    assert_eq!(count, expected);
                    opened = Some((begin.elapsed().as_micros(), snapshot()));
                }
                PageEvent::BeforePage => {
                    assert!(opened.is_some() && !decoding && pages < expected);
                    decoding = true;
                }
                PageEvent::Decoded(page) => {
                    assert!(decoding);
                    decoding = false;
                    pages += 1;
                    assert_eq!(page.page_no, pages);
                    if case != "raw" {
                        assert!(page.text.contains(&format!("P{pages:04}")));
                        assert!(page.text.contains(&format!("END{pages:04}")));
                        assert!(page.text.contains("COMMONMARK"));
                    }
                    nonempty += i64::from(!page.text.trim().is_empty());
                    chars += page.text.chars().count();
                    text_bytes += page.text.len();
                    hash.update(page.page_no.to_le_bytes());
                    hash.update((page.text.len() as u64).to_le_bytes());
                    hash.update(page.text.as_bytes());
                    if pages == expected {
                        last_page = Some((begin.elapsed().as_micros(), snapshot()));
                    }
                }
            }
            Ok(())
        })
        .expect("extract generated volume");
    let elapsed_us = begin.elapsed().as_micros();
    let returned = snapshot();
    let (open_us, opened) = opened.expect("missing Opened event");
    let (last_page_us, last_page) = last_page.expect("missing last page");
    assert!(!decoding && pages == expected && meta.page_count == pages);
    assert_eq!(nonempty, if case == "raw" { 0 } else { pages });
    let result = json!({
        "case": case, "fileBytes": bytes, "pages": pages, "nonempty": nonempty,
        "chars": chars, "textBytes": text_bytes, "textSha256": format!("{:x}", hash.finalize()),
        "metaSha256": meta_hash(&meta), "fileOpenUs": file_open_us, "openUs": open_us,
        "lastPageUs": last_page_us, "elapsedUs": elapsed_us,
        "memory": { "start": start, "opened": opened, "lastPage": last_page, "returned": returned }
    });
    println!("LEGERE_VOLUME {result}");
}
