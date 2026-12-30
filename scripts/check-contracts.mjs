#!/usr/bin/env node
// 契约一致性检查。
// 纯 Node 实现，不依赖 node_modules：CI 与本地都能直接跑。
//
// 检查前后端 DTO、事件、命令注册和入参名称、错误码。
//   1) DTO 字段：src/contracts/types.ts 的 camelCase 字段 == src-tauri/src/contracts/dto.rs 的 snake_case 字段转 camel
//   2) Command 名：src/contracts/cmd.ts 的 CMD 值集合 == src-tauri/src/contracts/cmd.rs 的常量值集合
//   3) 错误码：src/contracts/errors.ts 的 API_ERROR_CODES == src-tauri/src/error.rs 的 serde rename
// 任何一项不一致 -> exit 1（阻塞 pnpm build，见裁决 T3）。

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(root, p), "utf8");

// 保留 v1.3 的公开名称，避免前后端同时改名时漏报兼容性变化。
const publicCommands = [
  "ping", "app_info", "library_root_list", "library_root_add", "library_root_remove",
  "library_root_update", "library_root_replace", "library_pick_folder", "library_scan_start",
  "library_scan_now", "library_directory", "library_resume", "document_list", "document_get",
  "document_url", "document_recent", "document_touch_opened", "document_reading_history",
  "document_record_delete", "index_enqueue", "index_cancel", "index_status", "index_pause",
  "index_rebuild_all", "search_global", "search_global_count", "bookmark_list", "bookmark_create",
  "bookmark_update", "bookmark_delete", "progress_get", "progress_save", "settings_get_all",
  "settings_set", "db_integrity_check", "document_text",
];
const publicEvents = [
  "app://ready", "index://job-finished", "index://progress", "library://changed", "library://scan-progress",
];

const snakeToCamel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

/** 抽取 TS interface 的字段（支持 extends，支持同一行内的内联对象类型）。 */
function parseTsInterfaces(source) {
  const out = new Map();
  const lines = source.split(/\r?\n/);
  let current = null;
  let depth = 0;
  let inherited = [];

  for (const line of lines) {
    if (current === null) {
      const m = /^export interface\s+(\w+)(?:<[^>]*>)?\s*(?:extends\s+([\w,\s]+?))?\s*\{/.exec(line);
      if (m) {
        current = m[1];
        inherited = m[2] ? m[2].split(",").map((s) => s.trim()).filter(Boolean) : [];
        depth = 1;
        out.set(current, { fields: [], inherited });
      }
      continue;
    }
    if (depth === 1) {
      const f = /^\s+(\w+)\??\s*:/.exec(line);
      if (f && !line.trim().startsWith("//")) out.get(current).fields.push(f[1]);
    }
    depth += countBraces(line);
    if (depth <= 0) current = null;
  }
  return out;
}

/** 抽取 Rust struct 的 pub 字段。 */
function parseRustStructs(source) {
  const out = new Map();
  const lines = source.split(/\r?\n/);
  let current = null;
  let depth = 0;
  for (const line of lines) {
    if (current === null) {
      const m = /^pub struct\s+(\w+)(?:<[^>]*>)?\s*\{/.exec(line);
      if (m) {
        current = m[1];
        depth = 1;
        out.set(current, []);
      }
      continue;
    }
    const f = /^\s+pub\s+(\w+)\s*:/.exec(line);
    if (f) out.get(current).push(f[1]);
    depth += countBraces(line);
    if (depth <= 0) current = null;
  }
  return out;
}

function countBraces(line) {
  let d = 0;
  for (const ch of line) {
    if (ch === "{") d += 1;
    else if (ch === "}") d -= 1;
  }
  return d;
}

const problems = [];

// ── 1) DTO 字段 ──
const tsEvents = read("src/contracts/evt.ts");
const rsEvents = read("src-tauri/src/contracts/evt.rs");
const tsTypes = parseTsInterfaces(read("src/contracts/types.ts") + "\n" + tsEvents);
tsTypes.delete("EventMap");
const rsStructs = parseRustStructs(read("src-tauri/src/contracts/dto.rs") + "\n" + rsEvents);
for (const name of rsStructs.keys()) {
  if (!tsTypes.has(name)) problems.push("TS 侧缺少结构体: " + name);
}
const tsEvtNames = [...tsEvents.matchAll(/^\s{2}[A-Z_]+:\s*"([^"]+)"/gm)].map(m => m[1]).sort();
const rsEvtNames = [...rsEvents.matchAll(/^pub const E_\w+: &str = "([^"]+)"/gm)].map(m => m[1]).sort();
const eventMap = [...tsEvents.matchAll(/^\s{2}"([^"]+)":/gm)].map(m => m[1]).sort();
for (const names of [rsEvtNames, eventMap, publicEvents]) {
  if (names.join(",") !== tsEvtNames.join(",")) problems.push("事件名不一致: " + names.join(","));
}

const flattenTs = (name, seen = new Set()) => {
  const node = tsTypes.get(name);
  if (!node || seen.has(name)) return [];
  seen.add(name);
  const base = node.inherited.flatMap((parent) => flattenTs(parent, seen));
  return [...base, ...node.fields];
};

let comparedTypes = 0;
for (const [tsName, node] of tsTypes) {
  const rs = rsStructs.get(tsName);
  if (!rs) {
    problems.push(`Rust 侧缺少结构体: ${tsName}`);
    continue;
  }
  comparedTypes += 1;
  const tsFields = new Set(flattenTs(tsName));
  const rsFields = new Set(rs.map(snakeToCamel));
  for (const f of tsFields) if (!rsFields.has(f)) problems.push(`字段不一致 ${tsName}.${f}: 仅 TS 有`);
  for (const f of rsFields) if (!tsFields.has(f)) problems.push(`字段不一致 ${tsName}.${f}: 仅 Rust 有`);
}

// ── 2) Command 名 ──
const tsCmdValues = [...read("src/contracts/cmd.ts").matchAll(/^\s{2}[A-Z_]+:\s*"([a-z_]+)"/gm)].map((m) => m[1]);
const rsCmdSource = read("src-tauri/src/contracts/cmd.rs");
const rsConstants = new Map([...rsCmdSource.matchAll(/^pub const ([A-Z_]+): &str = "([a-z_]+)";/gm)].map(m => [m[1], m[2]]));
const rsCmdValues = [...rsConstants.values()];
const tsCmdSet = new Set(tsCmdValues);
const rsCmdSet = new Set(rsCmdValues);
for (const v of tsCmdSet) if (!rsCmdSet.has(v)) problems.push(`Command 仅 TS 有: ${v}`);
for (const v of rsCmdSet) if (!tsCmdSet.has(v)) problems.push(`Command 仅 Rust 有: ${v}`);
if (tsCmdSet.size !== publicCommands.length) problems.push(`Command 数量应为 ${publicCommands.length}，实际 ${tsCmdSet.size}`);
const rustRegistry = rsCmdSource.match(/pub const COMMAND_NAMES[^{=]*=\s*\[([\s\S]*?)\];/)?.[1] ?? "";
const registered = [...rustRegistry.matchAll(/\b([A-Z_]+)\s*,?/g)].map(m => rsConstants.get(m[1]));
const handlers = read("src-tauri/src/lib.rs").match(/generate_handler!\s*\[([\s\S]*?)\]/)?.[1] ?? "";
const invoked = [...handlers.matchAll(/commands::(?:[a-z_]+::)*([a-z_]+)/g)].map(m => m[1]);
const tsMap = [...read("src/contracts/cmd.ts").matchAll(/^\s{2}([a-z_]+):\s*\{\s*args:/gm)].map(m => m[1]);
for (const [label, names] of [
  ["公开命令", publicCommands],
  ["CMD", tsCmdValues], ["CommandMap", tsMap], ["Rust constants", rsCmdValues],
  ["Rust COMMAND_NAMES", registered], ["Tauri generate_handler!", invoked],
]) {
  if (names.length !== new Set(names).size) problems.push(`${label} 含重复注册`);
  for (const name of tsCmdSet) if (!names.includes(name)) problems.push(`${label} 缺少: ${name}`);
  for (const name of names) if (!tsCmdSet.has(name)) problems.push(`${label} 多出: ${name}`);
}

// 检查命令的顶层参数。AppHandle 和 State 由 Tauri 注入。
const tsArgs = new Map([...read("src/contracts/cmd.ts").matchAll(
  /^\s{2}([a-z_]+):\s*\{\s*args:\s*(?:\{([^{}]*)\}|Record<string,\s*never>)/gm,
)].map(([, name, body]) => [name, [...(body ?? "").matchAll(/(\w+)\??\s*:/g)].map(m => m[1]).sort()]));
const rustCommands = readdirSync(join(root,"src-tauri/src/commands")).filter(name => name.endsWith(".rs"))
  .map(name => read("src-tauri/src/commands/" + name)).join("\n");
const rsArgs = new Map([...rustCommands.matchAll(/pub async fn (\w+)\(\s*([^)]*)\)/g)].map(([, name, body]) =>
  [name, [...body.matchAll(/(?:^|,)\s*(\w+)\s*:\s*(\w+)/g)]
    .filter(m => !["AppHandle", "State"].includes(m[2])).map(m => snakeToCamel(m[1])).sort()]));
for (const name of tsCmdSet) {
  const client = tsArgs.get(name);
  const command = rsArgs.get(name);
  if (!client || !command || client.join(",") !== command.join(",")) {
    problems.push(name + " 参数不一致，TS=" + client + "，Rust=" + command);
  }
}

// ── 3) 错误码 ──
const tsCodes = new Set([...read("src/contracts/errors.ts").matchAll(/"(E_[A-Z_]+)"/g)].map((m) => m[1]));
const rsCodes = new Set([...read("src-tauri/src/error.rs").matchAll(/#\[serde\(rename = "(E_[A-Z_]+)"\)\]/g)].map((m) => m[1]));
for (const c of tsCodes) if (!rsCodes.has(c)) problems.push(`错误码仅 TS 有: ${c}`);
for (const c of rsCodes) if (!tsCodes.has(c)) problems.push(`错误码仅 Rust 有: ${c}`);
if (tsCodes.size !== 12) problems.push(`错误码数量应为 12，实际 ${tsCodes.size}`);

// ── 4) 调度器默认预算。历史修订表曾与代码中的实际默认值不一致。 ──
const defaults = read("src/render/types.ts").match(/export const DEFAULT_BUDGET[^=]*=\s*\{([^}]+)\}/)?.[1] ?? "";
const expectedBudget = { maxConcurrent: 3, cacheBytes: 268_435_456, prefetchPages: 1 };
for (const [field, expected] of Object.entries(expectedBudget)) {
  const value = defaults.match(new RegExp(field + ":\\s*([0-9_]+)"))?.[1]?.replaceAll("_", "");
  if (Number(value) !== expected) {
    problems.push("渲染默认预算 " + field + " 不一致，TS=" + value + "，预期=" + expected);
  }
}

// ── 输出 ──
console.log(`比对 DTO 类型数: ${comparedTypes}`);
console.log(`Command: TS ${tsCmdSet.size} / Rust ${rsCmdSet.size}`);
console.log(`错误码: TS ${tsCodes.size} / Rust ${rsCodes.size}`);
if (problems.length > 0) {
  console.error("\n契约不一致:");
  for (const p of problems) console.error("  - " + p);
  process.exit(1);
}
console.log("\n契约一致 ✓");
