//! Built by index-compare.mjs against the previous and current lopdf releases.
//! All pages are extracted by the application's callback, in order. Only hashes,
//! fixture names, timings, page counts and error codes leave the harness.
#![allow(dead_code)]
mod current;
mod error;
mod legacy;
mod pdf_input;
mod segment;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs::File, path::Path, time::Instant};

macro_rules! fingerprint {
    ($engine:ident, $path:expr) => {{
        use $engine::{LopdfExtractor, PageEvent, TextExtractor};
        let mut file = File::open($path).unwrap();
        let mut text = Sha256::new();
        let mut segments = Sha256::new();
        let mut pages = 0;
        let mut indexed = 0;
        let started = Instant::now();
        let mut open_us = None;
        let result = LopdfExtractor.extract(&mut file, 0, &mut |event| {
            match event {
                PageEvent::Opened(_) => open_us = Some(started.elapsed().as_micros()),
                PageEvent::Decoded(page) => {
                    pages += 1;
                    assert_eq!(pages, page.page_no);
                    text.update(page.page_no.to_be_bytes());
                    text.update((page.text.len() as u64).to_be_bytes());
                    text.update(page.text.as_bytes());
                    if $engine::looks_like_text(&page.text) {
                        indexed += 1;
                        let seg = if stringify!($engine)=="legacy" {
                            segment::tokens(&page.text).join(" ")
                        } else {
                            segment::build_seg_text(&page.text)
                        };
                        segments.update(page.page_no.to_be_bytes());
                        segments.update((seg.len() as u64).to_be_bytes());
                        segments.update(seg.as_bytes());
                    }
                }
                _ => {}
            }
            Ok(())
        });
        let elapsed = started.elapsed().as_micros();
        let result = match result {
            Ok(meta) => {
                assert_eq!(meta.page_count, pages);
                let metadata = json!([meta.title,meta.author,meta.subject,meta.keywords,
                    meta.producer,meta.creator,meta.creation_date]);
                json!({"pages":pages,"indexed":indexed,
                    "metadata":format!("{:x}",Sha256::digest(metadata.to_string())),
                    "text":format!("{:x}",text.finalize()),
                    "segmented":format!("{:x}",segments.finalize())})
            }
            Err(e) => json!({"error":e.code.as_str(),"pages":pages}),
        };
        (result, json!({"openUs":open_us,"totalUs":elapsed}))
    }};
}

fn compare(path: &Path) -> Value {
    let mut digest = Sha256::new();
    std::io::copy(&mut File::open(path).unwrap(), &mut digest).unwrap();
    let (a, old) = fingerprint!(legacy, path);
    let (b, new) = fingerprint!(current, path);
    let same = a == b;
    let mut record = json!({"fixture":path.file_name().unwrap().to_str().unwrap(),
        "sha256":format!("{:x}",digest.finalize()),"before":old,"after":new,"equal":same,"result":b});
    if !same {
        record["legacyResult"] = a;
    }
    record
}

fn main() {
    let args = std::env::args_os().collect::<Vec<_>>();
    let root = Path::new(&args[1]);
    let generated = Path::new(&args[2]);
    let mut files = std::fs::read_dir(root.join("fixtures/pdf"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "pdf"))
        .collect::<Vec<_>>();
    files.sort();
    assert!(files.len() >= 17);
    files.push(root.join("src-tauri/assets/sample.pdf"));
    for name in [
        "reader/short-12.pdf",
        "reader/mixed-1200.pdf",
        "reader/poster.pdf",
        "transport/range-1200.pdf",
        "transport/compact-1200.pdf",
        "extra/broken.pdf",
        "extra/columns.pdf",
        "extra/scan-35mp.pdf",
        "extra/background-12000.pdf",
    ] {
        files.push(generated.join(name));
    }
    let _ = segment::build_seg_text("warm");
    for path in files {
        println!("{}", compare(&path));
    }
}
