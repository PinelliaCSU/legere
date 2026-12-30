//! Plain text uses stable logical pages, shared by the index and reader.
//! No PDF conversion and no dependency on viewport dimensions or font size.
use std::{fs::File, io::Read};

use super::extract::{DocMeta, PageEvent, PageText, TextExtractor};
use crate::{
    db::io_err,
    error::{ApiError, ApiErrorCode},
    library::TextFormat,
};

const MAX_BYTES: u64 = 8 * 1024 * 1024;
const PAGE_CHARS: usize = 4096;

fn unsupported(message: &str) -> ApiError {
    ApiError::new(ApiErrorCode::Unsupported, message, false)
}

fn decode(bytes: &[u8]) -> Result<String, ApiError> {
    use encoding_rs::{GB18030, UTF_16BE, UTF_16LE};
    let result = if let Some(body) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        std::str::from_utf8(body).ok().map(str::to_owned)
    } else if let Some(body) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        UTF_16LE
            .decode_without_bom_handling_and_without_replacement(body)
            .map(|s| s.into_owned())
    } else if let Some(body) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        UTF_16BE
            .decode_without_bom_handling_and_without_replacement(body)
            .map(|s| s.into_owned())
    } else if let Ok(text) = std::str::from_utf8(bytes) {
        Some(text.to_owned())
    } else {
        GB18030
            .decode_without_bom_handling_and_without_replacement(bytes)
            .map(|s| s.into_owned())
    };
    let text = result
        .ok_or_else(|| unsupported("文本编码无法识别（支持 UTF-8、带 BOM 的 UTF-16、GB18030）"))?;
    if text
        .chars()
        .any(|c| c == '\0' || (c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\u{c}')))
    {
        return Err(unsupported("文件含有非文本控制字符，无法作为文本阅读"));
    }
    Ok(text.replace("\r\n", "\n").replace('\r', "\n"))
}

fn split_pages(mut text: &str) -> Vec<String> {
    let mut pages = Vec::new();
    while !text.is_empty() {
        let mut last_break = None;
        let mut limit = text.len();
        for (n, (offset, c)) in text.char_indices().enumerate() {
            if n == PAGE_CHARS {
                limit = offset;
                break;
            }
            if n >= PAGE_CHARS / 2 && c.is_whitespace() {
                last_break = Some(offset + c.len_utf8());
            }
        }
        let end = if limit < text.len() {
            last_break.unwrap_or(limit)
        } else {
            limit
        };
        pages.push(text[..end].to_owned());
        text = &text[end..];
    }
    if pages.is_empty() {
        pages.push(String::new());
    }
    pages
}

// Markdown has a soft page size: keep paragraphs, fenced code and display math together
// merely to meet the character target. Keep the source intact for indexing.
fn split_markdown_pages(text: &str) -> Vec<String> {
    let mut pages = Vec::new();
    let mut page_start = 0;
    let mut page_chars = 0;
    let mut block_start = 0;
    let mut append_block = |end: usize, chars: usize| {
        if page_chars >= PAGE_CHARS / 2 && page_chars + chars > PAGE_CHARS {
            pages.push(text[page_start..block_start].to_owned());
            page_start = block_start;
            page_chars = 0;
        }
        page_chars += chars;
        block_start = end;
        if page_chars >= PAGE_CHARS {
            pages.push(text[page_start..end].to_owned());
            page_start = end;
            page_chars = 0;
        }
    };
    let math_delimiter = |line: &str| {
        let body = line.trim_start_matches(' ');
        line.len() - body.len() <= 3 && body.trim_end() == "$$"
    };
    let mut fence: Option<(u8, usize)> = None;
    let mut math = false;
    let mut offset = 0;
    let mut block_chars = 0;
    let mut lines = text.split_inclusive('\n');
    while let Some(line) = lines.next() {
        let body = line.trim_start_matches(' ');
        if fence.is_none() && math_delimiter(line) {
            // An unmatched delimiter is ordinary text, not an open block.
            math = !math && lines.clone().any(math_delimiter);
        } else if !math && line.len() - body.len() <= 3 {
            if let Some(&marker) = body.as_bytes().first() {
                if matches!(marker, b'`' | b'~') {
                    let count = body.bytes().take_while(|&b| b == marker).count();
                    if count >= 3 {
                        let rest = &body[count..];
                        match fence {
                            Some((m, n)) if m == marker && count >= n && rest.trim().is_empty() => {
                                fence = None
                            }
                            None if marker == b'~' || !rest.contains('`') => {
                                fence = Some((marker, count))
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        offset += line.len();
        block_chars += line.chars().count();
        if fence.is_none() && !math && line.trim().is_empty() {
            append_block(offset, block_chars);
            block_chars = 0;
        }
    }
    if block_chars > 0 {
        append_block(text.len(), block_chars);
    }
    if page_start < text.len() || pages.is_empty() {
        pages.push(text[page_start..].to_owned());
    }
    pages
}

pub(crate) fn read_pages(file: &mut File, format: TextFormat) -> Result<Vec<String>, ApiError> {
    let size = file
        .metadata()
        .map_err(|e| io_err("读取文本大小失败", e))?
        .len();
    if size > MAX_BYTES {
        return Err(unsupported("当前支持不超过 8 MiB 的文本文件"));
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| io_err("读取文本失败", e))?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(unsupported("当前支持不超过 8 MiB 的文本文件"));
    }
    let text = decode(&bytes)?;
    Ok(match format {
        TextFormat::Plain => split_pages(&text),
        TextFormat::Markdown => split_markdown_pages(&text),
    })
}

pub(crate) struct PlainTextExtractor(pub TextFormat);

impl TextExtractor for PlainTextExtractor {
    fn extract(
        &self,
        file: &mut File,
        skip: i64,
        sink: &mut dyn FnMut(PageEvent) -> Result<(), ApiError>,
    ) -> Result<DocMeta, ApiError> {
        let pages = read_pages(file, self.0)?;
        let count = pages.len() as i64;
        if skip > count {
            return Err(unsupported("文本分段与索引不一致，请重新建立索引"));
        }
        sink(PageEvent::Opened(count))?;
        for (i, text) in pages.into_iter().enumerate().skip(skip.max(0) as usize) {
            sink(PageEvent::BeforePage)?;
            sink(PageEvent::Decoded(PageText {
                page_no: i as i64 + 1,
                text,
            }))?;
        }
        Ok(DocMeta {
            page_count: count,
            ..DocMeta::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn supports_bom_utf8_utf16_and_gb18030() {
        assert_eq!(
            decode(b"\xef\xbb\xbfhello\r\nworld").unwrap(),
            "hello\nworld"
        );
        assert_eq!(decode(&[0xff, 0xfe, 0x2d, 0x4e]).unwrap(), "中");
        assert_eq!(decode(&[0xfe, 0xff, 0x4e, 0x2d]).unwrap(), "中");
        assert_eq!(decode(&[0xd6, 0xd0, 0xce, 0xc4]).unwrap(), "中文");
        assert!(decode(b"\0bad").is_err());
        assert!(decode(b"\xef\xbb\xbf\xff").is_err());
    }

    #[test]
    fn logical_pages_preserve_all_text_and_unicode() {
        let source = format!("{}\n{}", "中文🙂".repeat(1000), "甲".repeat(6000));
        let pages = split_pages(&source);
        assert!(pages.len() > 1);
        assert!(pages.iter().all(|p| p.chars().count() <= PAGE_CHARS));
        assert_eq!(pages.concat(), source);
        assert_eq!(split_pages(""), vec![""]);
    }

    #[test]
    fn markdown_pages_keep_fenced_code_and_paragraphs_intact() {
        let intro = format!("# Heading\n\n{}\n\n", "intro ".repeat(650));
        let code = format!(
            "~~~rust\n{}\n\n# not a heading\n~~~\n\n",
            "line\n".repeat(900)
        );
        let end = "## Last section\n\nlegereanchor\n";
        let source = format!("{intro}{code}{end}");
        let pages = split_markdown_pages(&source);
        assert_eq!(pages, vec![intro, code, end.to_owned()]);
        assert_eq!(pages.concat(), source);
        assert_eq!(split_markdown_pages(""), vec![""]);
    }

    #[test]
    fn markdown_pages_keep_display_math_with_blank_lines_intact() {
        let intro = format!("{}\n\n", "intro ".repeat(650));
        let math = format!("$$\nx^2\n\n{}y^2\n$$\n\n", " + x".repeat(60));
        let source = format!("{intro}{math}");
        assert_eq!(split_markdown_pages(&source), vec![intro, math]);
    }
}
