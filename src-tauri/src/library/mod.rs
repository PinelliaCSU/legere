// M04 · 文献库扫描与增量判定（docs/03 M04 边界卡、docs/02 §8）。
//
// 边界：本模块只写「文件事实」（路径/大小/mtime），不解析 PDF、不分词、不建索引；
// 元数据与正文由 M09 经 M10 的 meta/text 任务产出。

pub mod dialog;
pub(crate) mod roots;
pub mod scan;
pub mod watch;

pub use dialog::pick_folder;
pub use scan::{ensure_root_dir, scan_root, FoundFile, ScanDiff, ScanOutcome};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TextFormat {
    Plain,
    Markdown,
}

pub(crate) fn text_format(path: &std::path::Path) -> Option<TextFormat> {
    let ext = path.extension()?;
    if ext.eq_ignore_ascii_case("txt") {
        Some(TextFormat::Plain)
    } else if ext.eq_ignore_ascii_case("md") {
        Some(TextFormat::Markdown)
    } else {
        None
    }
}

pub(crate) fn is_text(path: &std::path::Path) -> bool {
    text_format(path).is_some()
}

pub(crate) fn is_supported(path: &std::path::Path) -> bool {
    is_text(path)
        || path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod import_tests;

#[cfg(test)]
mod watch_tests;
