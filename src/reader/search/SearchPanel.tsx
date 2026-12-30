import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { resultExcerpt, type SearchCursor } from "./doc-search";
import { visitRanges, type PackedHit } from "./packed-hits";
import "./search-panel.css";

type Results = {
  hits: PackedHit[];
  active: SearchCursor | null;
  readPageText: (pageNo: number, request: AbortController) => Promise<string>;
  onSelect: (cursor: SearchCursor) => void;
};

type PanelProps = Results & {
  query: string;
  submitted: string;
  searching: boolean;
  failed: boolean;
  compact: boolean;
  count: number;
  ordinal: number;
  placeholder?: string;
  onQuery: (value: string) => void;
  onSubmit: () => void;
  onStep: (delta: 1 | -1) => void;
  onToggle: () => void;
  onClose: () => void;
};

const paths = {
  find: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6",
  up: "m6 15 6-6 6 6",
  down: "m6 9 6 6 6-6",
  panel: "M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM15 4v16",
  close: "M6 6l12 12M6 18 18 6",
};

function Icon({ name }: { name: keyof typeof paths }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

const Excerpt = memo(function Excerpt({ hit, range, readPageText }: {
  hit: PackedHit;
  range: number;
  readPageText: Results["readPageText"];
}) {
  const [parts, setParts] = useState<ReturnType<typeof resultExcerpt> | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void readPageText(hit.pageNo, request).then(text => {
      if (request.signal.aborted) return;
      visitRanges(hit.ranges, 0, range + 1, 0, (start, end, index) => {
        if (index === range) setParts(resultExcerpt(text, start, end));
      });
    }, () => {
      if (!request.signal.aborted) setFailed(true);
    });
    return () => request.abort();
  }, [hit, range, readPageText]);
  if (!parts) return <span className="lg-muted">{failed ? "点击查看原文" : "正在读取摘要…"}</span>;
  return <>{parts.before}<mark>{parts.match}</mark>{parts.after}</>;
});

// Keep the complete scroll range, but only load PDF text for nearby rows.
const rowRem = 6;
const overscan = 3;

function ResultList({ hits, active, readPageText, onSelect }: Results) {
  const list = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState({ start: 0, end: 12 });
  const activeIndex = hits.findIndex(hit => hit.pageNo === active?.pageNo);
  const measure = useCallback((follow: boolean) => {
    const el = list.current;
    if (!el) return;
    const height = parseFloat(getComputedStyle(document.documentElement).fontSize) * rowRem;
    if (follow && activeIndex >= 0) {
      const top = (el.firstElementChild as HTMLElement).offsetTop + activeIndex * height;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + height > el.scrollTop + el.clientHeight) el.scrollTop = top + height - el.clientHeight;
    }
    const start = Math.max(0, Math.floor(el.scrollTop / height) - overscan);
    const end = Math.ceil((el.scrollTop + el.clientHeight) / height) + overscan;
    setVisible(old => old.start === start && old.end === end ? old : { start, end });
  }, [activeIndex]);

  useLayoutEffect(() => {
    measure(true);
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(list.current!);
    return () => observer.disconnect();
  }, [measure, active?.rangeIndex]);

  return (
    <div className="lg-docsearch-list" ref={list} onScroll={() => measure(false)} tabIndex={0}
      role="region" aria-label="命中页面">
      <ul style={{ height: hits.length * rowRem + "rem" }}>
        {hits.slice(visible.start, visible.end).map((hit, i) => {
          const index = visible.start + i;
          const selected = index === activeIndex;
          const range = selected && active ? active.rangeIndex : 0;
          return (
            <li key={hit.pageNo} style={{ top: index * rowRem + "rem", height: rowRem + "rem" }}
              aria-posinset={index + 1} aria-setsize={hits.length}>
              <button type="button" className={selected ? "is-active" : ""} data-page-no={hit.pageNo}
                aria-current={selected ? "true" : undefined}
                onClick={() => onSelect({ pageNo: hit.pageNo, rangeIndex: range })}>
                <span className="lg-find-page">第 {hit.pageNo} 页
                  <span>{hit.ranges.length} 处</span>
                </span>
                <span className="lg-find-excerpt">
                  <Excerpt key={range} hit={hit} range={range} readPageText={readPageText} />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function SearchPanel(props: PanelProps) {
  const { query, compact, searching, submitted, failed, count, ordinal, hits, active } = props;
  const input = useRef<HTMLInputElement>(null);
  const toggle = compact ? "展开搜索结果" : "收起搜索结果";
  const focus = () => input.current?.focus({ preventScroll: true });
  const message = failed ? "搜索中断，回车重试" : searching ? "搜索中…" :
    submitted && !count ? "未找到匹配内容" : count ? "" : "按回车键搜索";
  return (
    <aside className={"lg-docsearch" + (compact ? " is-compact" : "")} aria-label="文内搜索">
      <div className="lg-find-header">
        <strong>文内搜索</strong>
        <button type="button" title={toggle} aria-label={toggle} aria-expanded={!compact}
          onClick={() => { props.onToggle(); focus(); }}><Icon name="panel" /></button>
        <button type="button" title="关闭搜索（Esc）" aria-label="关闭搜索" onClick={props.onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="lg-find-field">
        <button type="button" title="搜索（Enter）" aria-label="搜索" disabled={!query.trim()}
          onClick={() => { props.onSubmit(); focus(); }}><Icon name="find" /></button>
        <input ref={input} autoFocus aria-label="在本文中搜索" placeholder={props.placeholder ?? "输入关键词"} autoComplete="off" spellCheck={false} value={query}
          onChange={e => props.onQuery(e.target.value)}
          onKeyDown={e => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
            e.preventDefault();
            if (!submitted || failed) props.onSubmit();
            else props.onStep(e.shiftKey ? -1 : 1);
          }} />
      </div>
      <div className="lg-find-nav">
        <div role="status" className="lg-find-status">
          {message && <span className="lg-muted">{message}</span>}
          {count > 0 && <span className="lg-find-meter">{ordinal}/{count} 处</span>}
          {count > 0 && !compact && !message && <span className="lg-muted">共 {hits.length} 页</span>}
        </div>
        <button type="button" disabled={!active} title="上一处（Shift+Enter）" aria-label="上一处"
          onClick={() => { props.onStep(-1); focus(); }}><Icon name="up" /></button>
        <button type="button" disabled={!active} title="下一处（Enter）" aria-label="下一处"
          onClick={() => { props.onStep(1); focus(); }}><Icon name="down" /></button>
      </div>
      {!compact && hits.length > 0 && <ResultList hits={hits} active={active} readPageText={props.readPageText}
        onSelect={cursor => { props.onSelect(cursor); focus(); }} />}
    </aside>
  );
}
