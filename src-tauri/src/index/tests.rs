// M09 单测：内容流解析、质量判定、分词对称性。

use super::extract::{extract_from_content, looks_like_text};
use super::segment::{build_seg_text, segment_query, tokens};

#[test]
fn extracts_text_from_tj_operators() {
    let content = b"BT /F1 24 Tf 72 760 Td (Hello PDF) Tj ET";
    let text = extract_from_content(content);
    assert!(text.contains("Hello PDF"), "实际: {text:?}");
}

#[test]
fn extracts_text_from_tj_array() {
    let content = b"BT [(Hello) -200 (World)] TJ ET";
    let text = extract_from_content(content);
    assert!(
        text.contains("Hello") && text.contains("World"),
        "实际: {text:?}"
    );
}

#[test]
fn garbage_is_not_treated_as_text() {
    assert!(!looks_like_text(""));
    assert!(!looks_like_text("\u{FFFD}\u{FFFD}\u{FFFD}\u{FFFD}"));
    assert!(looks_like_text("中文分词的效果很好"));
    assert!(looks_like_text("Legere sample page 2026"));
}

#[test]
fn segmentation_is_deterministic_and_symmetric() {
    let a = tokens("中文分词的效果");
    let b = tokens("中文分词的效果");
    assert_eq!(a, b, "同一文本两次切分必须一致（V-04）");
    // 查询侧与文档侧走同一实现：查询串的 token 必须是文档 token 的子序列。
    assert!(a.windows(2).any(|w| w.len() == 2));
    let q = segment_query("分词");
    let mut idx = 0;
    for token in &q {
        let pos = a[idx..]
            .iter()
            .position(|t| t == token)
            .expect("查询 token 应出现在文档 token 中");
        idx += pos;
    }
}

#[test]
fn seg_text_is_space_joined() {
    let seg = build_seg_text("中文分词");
    assert!(seg.contains(' '), "seg_text 应以空格分隔 token：{seg:?}");
    assert!(!seg.contains("，"), "标点应被过滤");
}
// 真实 PDF 冒烟（默认 ignore）：用于确认 lopdf 提取在真实文档上的表现。
// 运行方式：
//   $env:LEGERE_REAL_PDF="D:\\path\\to.pdf"; cargo test real_pdf_extraction -- --ignored --nocapture
#[test]
#[ignore]
fn real_pdf_extraction_smoke() {
    let Ok(path) = std::env::var("LEGERE_REAL_PDF") else {
        panic!("需要设置 LEGERE_REAL_PDF 指向一个真实 PDF");
    };
    use super::extract::{looks_like_text, LopdfExtractor, TextExtractor};
    let extractor = LopdfExtractor;
    let mut file = std::fs::File::open(path).unwrap();
    let (mut with_text, mut total_chars) = (0, 0);
    let meta = extractor
        .extract(&mut file, 0, &mut |event| {
            if let super::extract::PageEvent::Decoded(p) = event {
                with_text += usize::from(looks_like_text(&p.text));
                total_chars += p.text.chars().count();
            }
            Ok(())
        })
        .expect("解析真实 PDF");
    println!(
        "real pdf: pages={} with_text={} total_chars={}",
        meta.page_count, with_text, total_chars
    );
    assert!(meta.page_count > 0, "页数应大于 0");
}

#[test]
fn real_fixture_streams_include_cjk_and_distinguish_empty_from_password_protected() {
    use super::extract::{LopdfExtractor, PageEvent, TextExtractor};
    use crate::error::ApiErrorCode;
    let read = |name: &str| {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../fixtures/pdf")
            .join(name);
        let mut file = std::fs::File::open(path).unwrap();
        let mut all = String::new();
        LopdfExtractor
            .extract(&mut file, 0, &mut |event| {
                if let PageEvent::Decoded(page) = event {
                    all.push_str(&page.text);
                }
                Ok(())
            })
            .map(|_| all)
    };
    for (name, text) in [
        ("cjk-zh-ucs2.pdf", "中文"),
        ("cjk-ja-ucs2.pdf", "日本語"),
        ("cjk-ko-ucs2.pdf", "한국어"),
        ("encrypted-rc4-empty-user-password.pdf", "Encrypted RC4"),
        ("linearized.pdf", "Linearized PDF"),
    ] {
        let extracted = read(name).unwrap();
        assert!(extracted.contains(text), "{name} {extracted:?}");
        assert!(looks_like_text(&extracted));
    }
    assert!(read("scanned-jpeg.pdf").unwrap().trim().is_empty());
    assert_eq!(
        read("encrypted-rc4-user-password.pdf").unwrap_err().code,
        ApiErrorCode::PdfEncrypted
    );
}

#[test]
fn indexed_tokens_are_exactly_query_tokens_for_mixed_language_pages() {
    for text in [
        "",
        "  \n \t ",
        "123! A.B-c D++ #",
        "İstanbul ÉCOLE ΟΣ ΣΌΣ",
        "Die Welt – 中文，한글",
        "第1巻　日本語 English 中文 #3045",
        "📕...???",
        "e\u{301} ß",
        "http://a.b/c_PDF",
    ] {
        assert_eq!(
            build_seg_text(text),
            segment_query(text).join(" "),
            "{text}"
        );
    }
}
