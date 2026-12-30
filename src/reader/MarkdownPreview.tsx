import { useMemo, type ReactElement } from "react";
import MarkdownIt from "markdown-it";
import katex from "katex";
import "katex/dist/katex.min.css";

const markdown = new MarkdownIt({ html: false, linkify: false });
const escape = markdown.utils.escapeHtml;

function renderMath(source: string, displayMode: boolean): string {
  try {
    return katex.renderToString(source, {
      displayMode,
      trust: false,
      maxExpand: 500,
      maxSize: 20,
      strict: "ignore",
    });
  } catch {
    const delimiter = displayMode ? "$$" : "$";
    return `<code class="lg-md-math-error">${escape(delimiter + source + delimiter)}</code>`;
  }
}

markdown.inline.ruler.after("backticks", "math_inline", (state, silent) => {
  const start = state.pos;
  const source = state.src;
  if (source[start] !== "$" || source[start - 1] === "$" || /[\s$]/u.test(source[start + 1] ?? "$")) return false;

  const tail = /\\[^\n]|[^\\$\n]+|\$/gy;
  tail.lastIndex = start + 1;
  for (let match = tail.exec(source); match && match.index < state.posMax; match = tail.exec(source)) {
    if (match[0] !== "$") continue;
    const end = match.index;
    if (/\s/u.test(source[end - 1]!) || /[\d$]/u.test(source[end + 1] ?? "")) return false;
    if (!silent) state.push("math_inline", "", 0).content = source.slice(start + 1, end);
    state.pos = end + 1;
    return true;
  }
  return false;
});

markdown.block.ruler.before("fence", "math_block", (state, start, end, silent) => {
  const lineText = (line: number) =>
    state.src.slice(state.bMarks[line]! + state.tShift[line]!, state.eMarks[line]!).trimEnd();
  const first = lineText(start);
  if (state.sCount[start]! - state.blkIndent >= 4 || !first.startsWith("$$") || first.startsWith("$$$")) return false;

  const opening = first.slice(2);
  let last = start;
  let content = opening;
  if (opening.endsWith("$$")) {
    content = opening.slice(0, -2);
  } else if (!opening) {
    do {
      last++;
      if (last >= end || (state.sCount[last]! < state.blkIndent && !state.isEmpty(last))) return false;
    } while (lineText(last) !== "$$");
    content = state.getLines(start + 1, last, state.blkIndent, false);
  } else {
    return false;
  }

  if (!content.trim()) return false;
  if (silent) return true;
  const token = state.push("math_block", "", 0);
  token.block = true;
  token.content = content.trim();
  token.map = [start, last + 1];
  state.line = last + 1;
  return true;
}, { alt: ["paragraph", "reference", "blockquote", "list"] });

markdown.renderer.rules.math_inline = (tokens, index) => renderMath(tokens[index]!.content, false);
markdown.renderer.rules.math_block = (tokens, index) =>
  `<div class="lg-md-math-display">${renderMath(tokens[index]!.content, true)}</div>\n`;

// Keep document links and images inert in the desktop WebView.
markdown.renderer.rules.link_open = (tokens, index) =>
  `<span class="lg-md-link" title="${escape(String(tokens[index]!.attrGet("href") ?? ""))}">`;
markdown.renderer.rules.link_close = () => "</span>";
markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
  const token = tokens[index]!;
  const source = String(token.attrGet("src") ?? "");
  const alt = renderer.renderInlineAsText(token.children ?? [], options, env);
  return `<span class="lg-md-image" title="${escape(source)}">[图片：${escape(alt || source)}]</span>`;
};
markdown.renderer.rules.table_open = () => '<div class="lg-md-table-wrap"><table>\n';
markdown.renderer.rules.table_close = () => "</table></div>\n";

markdown.core.ruler.after("inline", "task_list", ({ tokens, Token }) => {
  for (let i = 0; i < tokens.length - 2; i++) {
    const item = tokens[i]!;
    const paragraph = tokens[i + 1]!;
    const inline = tokens[i + 2]!;
    if (item.type !== "list_item_open" || paragraph.type !== "paragraph_open" || inline.type !== "inline") continue;
    const marker = /^\[([ xX])\][ \t]+/.exec(inline.content);
    const first = inline.children?.[0];
    if (!marker || first?.type !== "text" || !first.content.startsWith(marker[0])) continue;

    first.content = first.content.slice(marker[0].length);
    item.attrJoin("class", "lg-md-task");
    const checkbox = new Token("task_checkbox", "", 0);
    checkbox.content = marker[1]!.toLowerCase();
    inline.children!.unshift(checkbox);
  }
});
markdown.renderer.rules.task_checkbox = (tokens, index) =>
  `<input type="checkbox" disabled aria-label="任务状态"${tokens[index]!.content === "x" ? " checked" : ""}>`;

export function MarkdownPreview({ text, scale = 1 }: { text: string; scale?: number }): ReactElement {
  const html = useMemo(() => text.trim() ? markdown.render(text) : "<p>（空文档）</p>", [text]);
  return <div className="lg-md-preview" style={{ fontSize: `${scale * 18}px` }} dangerouslySetInnerHTML={{ __html: html }} />;
}
