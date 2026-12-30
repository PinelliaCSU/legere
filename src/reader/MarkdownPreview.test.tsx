import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownPreview } from "./MarkdownPreview";

const render = (text: string) => renderToStaticMarkup(<MarkdownPreview text={text} />);

describe("offline Markdown reading preview", () => {
  it("renders common notes, headings, emphasis, lists, quotes and code", () => {
    const text = "# 中文标题\n\n**加粗** *斜体* ~~删除~~ `x < y`\n\n> 引用\n\n- 第一项\n  - 子项\n- [x] 完成\n\n3. 三\n4. 四\n\n```js\nconst a = '<tag>';\n\n# not a heading\n```\n\n---";
    const html = render(text);
    expect(html).toContain("<h1>中文标题</h1>");
    expect(html).toContain("<strong>加粗</strong>");
    expect(html).toContain("<em>斜体</em>");
    expect(html).toContain("<s>删除</s>");
    expect(html).toContain("<code>x &lt; y</code>");
    expect(html).toMatch(/<blockquote>\s*<p>引用<\/p>\s*<\/blockquote>/);
    expect(html).toMatch(/<ul>\s*<li>子项<\/li>\s*<\/ul>/);
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('<ol start="3">');
    expect(html).toContain("# not a heading");
    expect(html).not.toContain("<h1>not a heading");
    expect(html).toContain("&lt;tag&gt;");
    expect(html).toContain("<hr>");
  });

  it("renders aligned GFM-style tables and preserves literal punctuation", () => {
    const html = render("| 名称 | 数量 |\n| :--- | ---: |\n| **书籍** | 2 |\n\nmy_var_name \\*literal\\*");
    expect(html).toContain("<table>");
    expect(html).toContain('<th style="text-align:right">数量</th>');
    expect(html).toContain("<strong>书籍</strong>");
    expect(html).toContain("my_var_name *literal*");
  });

  it("never injects source HTML, navigates links, or fetches images", () => {
    const html = render("<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert) [note][ref] ![图片](https://example.invalid/a.png)\n\n[ref]: https://example.invalid/note");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain('class="lg-md-link"');
    expect(html).toContain('class="lg-md-image"');
    expect(html).not.toMatch(/<(?:script|img|a)\b/);
    expect(html).not.toContain('href=');
  });

  it("renders inline and display math while leaving code and escaped dollars intact", () => {
    const html = render([
      "收入 \\$5，成本 $10，公式 $x_i^2$。", "",
      "$$\\frac{1}{2}$$", "",
      "$$", "\\begin{aligned} x &= 1 \\\\ y &= 2 \\end{aligned}", "$$", "",
      "`$literal$`", "", "```", "$$literal$$", "```",
    ].join("\n"));
    expect(html.match(/class="katex"/g)).toHaveLength(3);
    expect(html.match(/class="lg-md-math-display"/g)).toHaveLength(2);
    expect(html).toContain("收入 $5，成本 $10，公式");
    expect(html).toContain("<code>$literal$</code>");
    expect(html).toContain("$$literal$$");
  });

  it("keeps invalid TeX readable and blocks URL and image commands in valid TeX", () => {
    const html = render(String.raw`$\unknown{x}$ $\href{https://example.invalid}{x}$ $\includegraphics{https://example.invalid/a.png}$`);
    expect(html).toContain('class="lg-md-math-error"');
    expect(html).toContain(String.raw`$\unknown{x}$`);
    expect(html).not.toMatch(/<(?:a|img)\b|\b(?:href|src)=/);
  });
});
