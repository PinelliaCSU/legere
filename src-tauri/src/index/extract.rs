//! A single lopdf document with one decoded page handed to the sink at a time.
//! No whole-book Vec<String>. The file is the verified open handle, not another
//! lookup by name. Opening the PDF and each individual decode are timed separately.
use std::{collections::BTreeMap, fs::File, time::Instant};

use crate::error::{ApiError, ApiErrorCode};
use lopdf::{Document, Encoding, Object, ObjectId};

#[derive(Debug, Clone)]
pub struct PageText {
    pub page_no: i64,
    pub text: String,
}

#[derive(Debug, Clone, Default)]
pub struct DocMeta {
    pub page_count: i64,
    pub title: Option<String>,
    pub author: Option<String>,
    pub subject: Option<String>,
    pub keywords: Option<String>,
    pub producer: Option<String>,
    pub creator: Option<String>,
    pub creation_date: Option<String>,
}

pub enum PageEvent {
    Opened(i64),
    BeforePage,
    Decoded(PageText),
}

pub trait TextExtractor: Send + Sync {
    fn extract(
        &self,
        file: &mut File,
        skip: i64,
        sink: &mut dyn FnMut(PageEvent) -> Result<(), ApiError>,
    ) -> Result<DocMeta, ApiError>;
}

pub struct LopdfExtractor;

fn corrupt(detail: impl ToString) -> ApiError {
    ApiError::new(
        ApiErrorCode::PdfCorrupt,
        "PDF 页面内容损坏，索引未发布",
        false,
    )
    .with_detail(detail.to_string())
}

fn encrypted() -> ApiError {
    ApiError::new(
        ApiErrorCode::PdfEncrypted,
        "这个 PDF 有密码保护，暂不支持索引",
        false,
    )
}

impl TextExtractor for LopdfExtractor {
    fn extract(
        &self,
        file: &mut File,
        skip: i64,
        sink: &mut dyn FnMut(PageEvent) -> Result<(), ApiError>,
    ) -> Result<DocMeta, ApiError> {
        #[cfg(test)]
        crate::jobs::gates::reach("extract");
        let opened = Instant::now();
        let result = super::pdf_input::load(file);
        tracing::debug!(
            elapsed_us = opened.elapsed().as_micros() as u64,
            "index.open"
        );
        let doc = result.map_err(|e| {
            let reason = e.to_string().to_lowercase();
            if reason.contains("encrypt") || reason.contains("password") {
                encrypted()
            } else {
                corrupt(e)
            }
        })?;
        if doc.is_encrypted() {
            return Err(encrypted());
        }
        let pages = doc.get_pages();
        let mut meta = DocMeta {
            page_count: pages.len() as i64,
            ..Default::default()
        };
        if meta.page_count == 0 || skip > meta.page_count {
            return Err(corrupt("无法遍历全部页面"));
        }
        if let Ok(count) = doc
            .catalog()
            .and_then(|c| c.get_deref(b"Pages", &doc))
            .and_then(Object::as_dict)
            .and_then(|d| d.get_deref(b"Count", &doc))
            .and_then(Object::as_i64)
        {
            if count != meta.page_count {
                return Err(corrupt("页面数与页树不符"));
            }
        }
        if let Ok(info) = doc
            .trailer
            .get_deref(b"Info", &doc)
            .and_then(Object::as_dict)
        {
            let get = |key: &[u8]| -> Option<String> {
                let bytes = info.get_deref(key, &doc).ok()?.as_str().ok()?;
                let mut s = String::new();
                push_pdf_string(&mut s, bytes);
                let value = s.trim();
                (!value.is_empty()).then(|| value.to_owned())
            };
            meta.title = get(b"Title");
            meta.author = get(b"Author");
            meta.subject = get(b"Subject");
            meta.keywords = get(b"Keywords");
            meta.producer = get(b"Producer");
            meta.creator = get(b"Creator");
            meta.creation_date = get(b"CreationDate");
        }
        sink(PageEvent::Opened(meta.page_count))?;
        for (number, id) in pages.into_iter().skip(skip as usize) {
            sink(PageEvent::BeforePage)?;
            let started = Instant::now();
            let page = decode_page(&doc, id);
            tracing::debug!(
                page_no = number,
                elapsed_us = started.elapsed().as_micros() as u64,
                "index.decode"
            );
            let text = page.map_err(|e| corrupt(format!("page {number}: {e}")))?;
            sink(PageEvent::Decoded(PageText {
                page_no: i64::from(number),
                text,
            }))?;
        }
        Ok(meta)
    }
}

/// lopdf 0.48 can return the incomplete output of a failed Flate stream.
/// For ordinary page streams require an actual end marker. Preserve its
/// tolerance for an incorrect zlib checksum only after a complete raw stream.
fn append_flate(input: &[u8], bytes: &mut Vec<u8>, limit: usize) -> lopdf::Result<()> {
    use flate2::{Decompress, FlushDecompress, Status};
    let initial = bytes.len();
    let mut block = [0; 8192];
    for zlib in [true, false] {
        let data = if zlib {
            input
        } else {
            if input.len() < 3
                || input[0] & 0x0f != 8
                || input[0] >> 4 > 7
                || input[1] & 0x20 != 0
                || !u16::from_be_bytes([input[0], input[1]]).is_multiple_of(31)
            {
                break;
            }
            bytes.truncate(initial);
            &input[2..]
        };
        let mut decoder = Decompress::new(zlib);
        loop {
            let offset = decoder.total_in();
            let old = decoder.total_out();
            let Ok(status) =
                decoder.decompress(&data[offset as usize..], &mut block, FlushDecompress::None)
            else {
                break;
            };
            if decoder.total_out() > limit as u64 {
                return Err(lopdf::Error::InvalidStream(
                    "page content exceeds decode limit".into(),
                ));
            }
            let count = (decoder.total_out() - old) as usize;
            bytes.extend_from_slice(&block[..count]);
            if status == Status::StreamEnd {
                return Ok(());
            }
            if count == 0 && decoder.total_in() == offset {
                break;
            }
        }
    }
    Err(lopdf::Error::InvalidStream(
        "incomplete Flate page stream".into(),
    ))
}

fn append_stream(doc: &Document, stream: &lopdf::Stream, bytes: &mut Vec<u8>) -> lopdf::Result<()> {
    // Bound the whole page, including arrays of filtered streams. lopdf treats
    // an invalid /Filter value as no filter, and an empty filter array as no
    // output. Resolve uncommon indirect names and validate before decoding.
    let remaining = lopdf::DEFAULT_MAX_DECOMPRESSED_SIZE.saturating_sub(bytes.len());
    let mut plain = || {
        if stream.content.len() > remaining {
            return Err(lopdf::Error::InvalidStream(
                "page content exceeds decode limit".into(),
            ));
        }
        bytes.extend_from_slice(&stream.content);
        Ok(())
    };
    let Ok(raw) = stream.dict.get(b"Filter") else {
        return plain();
    };
    let filter = doc.dereference(raw)?.1;
    let mut indirect = matches!(raw, Object::Reference(_));
    match filter {
        Object::Null => return plain(),
        Object::Name(_) => {}
        Object::Array(names) => {
            if names.is_empty() {
                return plain();
            }
            for name in names {
                doc.dereference(name)?.1.as_name()?;
                indirect |= matches!(name, Object::Reference(_));
            }
        }
        _ => return Err(lopdf::Error::InvalidStream("invalid page filter".into())),
    }
    // Direct names and arrays of names need no copy of the compressed stream.
    let mut resolved;
    let source = if indirect {
        let mut names = filter.clone();
        if let Object::Array(items) = &mut names {
            for item in items {
                if matches!(item, Object::Reference(_)) {
                    *item = doc.dereference(item)?.1.clone();
                }
            }
        }
        resolved = stream.clone();
        resolved.dict.set("Filter", names);
        &resolved
    } else {
        stream
    };
    let single = match source.dict.get(b"Filter")? {
        Object::Name(name) => Some(name.as_slice()),
        Object::Array(names) if names.len() == 1 => Some(names[0].as_name()?),
        _ => None,
    };
    if matches!(single, Some(b"FlateDecode" | b"Fl")) && !source.dict.has(b"DecodeParms") {
        return append_flate(&source.content, bytes, remaining);
    }
    bytes.extend(source.decompressed_content_with_limit(remaining)?);
    Ok(())
}

fn decode_page(doc: &Document, id: ObjectId) -> lopdf::Result<String> {
    decode_page_with_font_limit(doc, id, lopdf::DEFAULT_MAX_DECOMPRESSED_SIZE)
}

fn decode_page_with_font_limit(
    doc: &Document,
    id: ObjectId,
    font_limit: usize,
) -> lopdf::Result<String> {
    let page = doc.get_dictionary(id)?;
    if !page.has(b"Contents") {
        return Ok(String::new());
    }
    let mut bytes = Vec::new();
    let mut append = |item: &Object| -> lopdf::Result<()> {
        let stream = doc.dereference(item)?.1.as_stream()?;
        append_stream(doc, stream, &mut bytes)?;
        bytes.push(b'\n');
        Ok(())
    };
    // get_page_content silently swallows missing stream references and failed
    // decompression. Here an empty page succeeds and a broken stream fails.
    match page.get_deref(b"Contents", doc)? {
        Object::Null => return Ok(String::new()),
        Object::Array(items) => {
            for item in items {
                append(item)?;
            }
        }
        stream => append(stream)?,
    }
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Ok(String::new());
    }
    let mut encodings = BTreeMap::new();
    for (name, font) in doc.get_page_fonts(id)? {
        if font.has(b"ToUnicode") || font.has(b"Encoding") {
            match font.get_font_encoding_with_limit(doc, font_limit) {
                Ok(encoding) => {
                    encodings.insert(name, encoding);
                }
                // A size limit is a failed page, never a successful fallback
                // to incorrectly decoded text. Retain other font fallbacks.
                Err(
                    e @ lopdf::Error::Decompress(lopdf::DecompressError::MemoryLimitExceeded {
                        ..
                    }),
                ) => return Err(e),
                Err(_) => {}
            }
        }
    }
    decode_text(&bytes, &encodings)
}

#[cfg(test)]
pub fn extract_from_content(content: &[u8]) -> String {
    decode_text(content, &BTreeMap::new()).expect("valid fixture stream")
}

fn decode_text(content: &[u8], fonts: &BTreeMap<Vec<u8>, Encoding<'_>>) -> lopdf::Result<String> {
    let parsed = lopdf::content::Content::decode_strict(content)?;
    let mut buf = String::new();
    let mut encoding: Option<&Encoding<'_>> = None;
    for op in parsed.operations {
        let append = |out: &mut String, bytes: &[u8]| {
            if !bytes.starts_with(&[0xfe, 0xff]) {
                if let Some(Encoding::SimpleEncoding(name)) = encoding {
                    // Only these named CMaps define big-endian Unicode input.
                    // Identity-H/V alone describes CIDs and needs its ToUnicode map.
                    if let Some(pos) = name.iter().position(|b| *b == b'-') {
                        let (prefix, suffix) = (&name[..pos], &name[pos + 1..]);
                        if matches!(prefix, b"UniGB" | b"UniCNS" | b"UniJIS" | b"UniKS")
                            && matches!(suffix, b"UCS2-H" | b"UCS2-V" | b"UTF16-H" | b"UTF16-V")
                        {
                            push_utf16be(out, bytes);
                            return;
                        }
                    }
                }
                if let Some(s) = encoding.and_then(|e| Document::decode_text(e, bytes).ok()) {
                    if !s.is_empty() {
                        out.push_str(&s);
                        return;
                    }
                }
            }
            push_pdf_string(out, bytes);
        };
        match op.operator.as_str() {
            "Tf" => {
                encoding = op
                    .operands
                    .first()
                    .and_then(|o| o.as_name().ok())
                    .and_then(|name| fonts.get(name));
            }
            "Tj" | "'" | "\"" => {
                let Some(Object::String(bytes, _)) = op.operands.last() else {
                    return Err(lopdf::Error::InvalidStream("expected text string".into()));
                };
                append(&mut buf, bytes);
            }
            "TJ" => {
                let Some(Object::Array(items)) = op.operands.first() else {
                    return Err(lopdf::Error::InvalidStream("expected text array".into()));
                };
                for item in items {
                    match item {
                        Object::String(bytes, _) => append(&mut buf, bytes),
                        Object::Integer(_) | Object::Real(_) => {}
                        _ => {
                            return Err(lopdf::Error::InvalidStream(
                                "invalid text array entry".into(),
                            ))
                        }
                    }
                }
            }
            "ET" | "Td" | "TD" | "T*" | "TL" => buf.push('\n'),
            _ => {}
        }
    }
    Ok(buf)
}

fn push_utf16be(buf: &mut String, bytes: &[u8]) {
    let (pairs, _) = bytes.as_chunks::<2>();
    let units = pairs.iter().copied().map(u16::from_be_bytes);
    buf.extend(char::decode_utf16(units).map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER)));
}

fn push_pdf_string(buf: &mut String, bytes: &[u8]) {
    // PDF 文本字符串可能是 PDFDocEncoding 或 UTF-16BE（带 BOM）。
    if bytes.starts_with(&[0xFE, 0xFF]) {
        push_utf16be(buf, &bytes[2..]);
    } else {
        buf.push_str(&String::from_utf8_lossy(bytes));
    }
}

/// 文本质量判定：乱码比例过高就当没有文本层（扫描件/CID 未解码）。
pub fn looks_like_text(text: &str) -> bool {
    let total = text.chars().count();
    if total == 0 {
        return false;
    }
    let bad = text
        .chars()
        .filter(|c| {
            *c == '\u{FFFD}'
                || (!c.is_whitespace()
                    && !c.is_alphanumeric()
                    && !c.is_ascii_punctuation()
                    && !is_cjk(*c))
        })
        .count();
    let meaningful = text.chars().filter(|c| c.is_alphanumeric()).count();
    // 规则：必须有足够多的字母/汉字，且坏字符占比 < 30%。
    meaningful * 10 >= total && bad * 10 <= total * 3
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x3000..=0x303F | 0xFF00..=0xFFEF)
}

#[cfg(test)]
mod stream_tests {
    use super::*;
    use lopdf::{dictionary, Stream};

    fn page(doc: &mut Document, contents: Object) -> lopdf::Result<String> {
        let id = doc.add_object(dictionary! {
            "Type" => "Page", "Resources" => dictionary! {}, "Contents" => contents,
        });
        decode_page(doc, id)
    }

    fn stream(doc: &mut Document, content: &[u8], filter: Object) -> Object {
        doc.add_object(Stream::new(
            dictionary! {"Filter"=>filter},
            content.to_vec(),
        ))
        .into()
    }

    #[test]
    fn a_font_decompression_limit_failure_must_not_publish_fallback_text() {
        use std::io::Write;
        let mut doc = Document::new();
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&[b' '; 4096]).unwrap();
        let unicode = doc.add_object(Stream::new(
            dictionary! {"Filter"=>"FlateDecode"},
            encoder.finish().unwrap(),
        ));
        let font = doc.add_object(
            dictionary! {"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica",
            "ToUnicode"=>unicode,"Encoding"=>"WinAnsiEncoding"},
        );
        let text = stream(&mut doc, b"BT /F1 10 Tf (hello) Tj ET", Object::Null);
        let page = doc.add_object(dictionary!{
            "Type"=>"Page","Resources"=>dictionary!{"Font"=>dictionary!{"F1"=>font}},"Contents"=>text
        });
        assert_eq!(decode_page(&doc, page).unwrap().trim(), "hello");
        assert!(matches!(
            decode_page_with_font_limit(&doc, page, 1024),
            Err(lopdf::Error::Decompress(
                lopdf::DecompressError::MemoryLimitExceeded { .. }
            ))
        ));
    }

    #[test]
    fn broken_content_never_publishes_a_blank_page_or_a_valid_prefix() {
        let mut doc = Document::new();
        assert!(page(&mut doc, Object::Reference((99999, 0))).is_err());
        let valid = stream(&mut doc, b"BT (valid) Tj ET", Object::Null);
        for (content, filter) in [
            ("BT (unterminated", Object::Null),
            ("BT 42 Tj ET", Object::Null),
            ("BT (missing array) TJ ET", Object::Null),
            ("BT [(ok) null] TJ ET", Object::Null),
            ("BT (not plain) Tj ET", Object::Integer(42)),
            ("BT (not plain) Tj ET", Object::Array(vec![Object::Null])),
            (
                "BT (not plain) Tj ET",
                Object::Name(b"Unsupported".to_vec()),
            ),
            ("bad zlib data", Object::Name(b"FlateDecode".to_vec())),
        ] {
            let invalid = stream(&mut doc, content.as_bytes(), filter);
            assert!(page(&mut doc, invalid.clone()).is_err(), "{content}");
            let sequence = Object::Array(vec![valid.clone(), invalid]);
            assert!(page(&mut doc, sequence).is_err(), "{content}");
        }
    }

    #[test]
    fn blank_content_tolerant_text_and_indirect_filters_remain_readable() {
        let mut doc = Document::new();
        for contents in [Object::Array(vec![]), Object::Null] {
            assert!(page(&mut doc, contents).unwrap().is_empty());
        }
        let body = b"BT (a) ' 1 2 (b) \" [(c) 12.5 (d)] TJ ET";
        for filter in [Object::Null, Object::Array(vec![])] {
            let contents = stream(&mut doc, body, filter);
            assert_eq!(page(&mut doc, contents).unwrap().trim(), "abcd");
        }
        let hex = body
            .iter()
            .map(|byte| format!("{byte:02X}"))
            .collect::<String>()
            + ">";
        let name = doc.add_object(Object::Name(b"ASCIIHexDecode".to_vec()));
        let array = doc.add_object(Object::Array(vec![name.into()]));
        for filter in [name.into(), array.into()] {
            let contents = stream(&mut doc, hex.as_bytes(), filter);
            assert_eq!(page(&mut doc, contents).unwrap().trim(), "abcd");
        }
    }

    #[test]
    fn a_truncated_flate_stream_can_look_like_a_complete_text_page() {
        use std::io::Write;
        let first = b"BT (prefix) Tj ET";
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(first).unwrap();
        encoder.flush().unwrap();
        let split = encoder.get_ref().len();
        encoder.write_all(b" BT (suffix) Tj ET").unwrap();
        let mut data = encoder.finish().unwrap();
        data.truncate(split);
        let filter = Object::Name(b"FlateDecode".to_vec());
        let upstream = Stream::new(dictionary! {"Filter"=>filter.clone()}, data.clone());
        // Record the behavior that makes a separate completion check necessary.
        if let Ok(partial) = upstream.decompressed_content_with_limit(1024) {
            assert_eq!(partial, first);
            assert_eq!(extract_from_content(&partial).trim(), "prefix");
            println!(
                "index_flate upstream_partial_bytes={} complete=false",
                partial.len()
            );
        }
        let mut doc = Document::new();
        let truncated = stream(&mut doc, &data, filter);
        assert!(page(&mut doc, truncated).is_err());
    }

    #[test]
    fn flate_requires_complete_data_and_rejects_partial_output() {
        use std::io::Write;
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        let raw = b"BT (legere) Tj ET\n".repeat(8192);
        encoder.write_all(&raw).unwrap();
        let mut data = encoder.finish().unwrap();
        let mut output = vec![0];
        append_flate(&data, &mut output, raw.len()).unwrap();
        assert_eq!(&output[1..], raw);
        assert!(append_flate(&data, &mut Vec::new(), raw.len() - 1).is_err());
        let mut partial = Vec::new();
        assert!(append_flate(&data[..data.len() / 2], &mut partial, raw.len()).is_err());
        *data.last_mut().unwrap() ^= 1;
        output.clear();
        append_flate(&data, &mut output, raw.len()).unwrap();
        assert_eq!(output, raw);
    }
}
