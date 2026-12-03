/** 工具注册表 + 公共约束（设计文档 §4 / §7.3）
 *
 * 分页硬上限 500 条 / 单响应文本 256KB；compact 截断 value/stack（80 字符 /
 * top-1 帧）+ truncated 标记；返回 structuredContent（JSON）+ 文本渲染。
 *
 * P0-3 / P2-5 增强：
 * - 通用字段投影 `fields` / `max_bytes_per_field` / `where`
 * - 超限自动落盘到 `<trace_root>/_mcp_overflow/` 并回显字段级体积归因 + jq / trace_query.py 命令
 */
import * as fs from "fs";
import * as path from "path";

export const HARD_LIMIT = 500;
export const DEFAULT_LIMIT = 50;
export const MAX_TEXT_BYTES = 256 * 1024;
export const COMPACT_VALUE_MAX = 80;
export const COMPACT_OBJECT_MAX = 512;

export class ToolError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ToolError";
  }
}

export type ToolHandler = (
  args: Record<string, any>,
  mgr: any,
) => Record<string, any> | Promise<Record<string, any>>;

export interface Tool {
  name: string;
  description: string;
  input_schema: Record<string, any>;
  handler: ToolHandler;
}

export const TOOLS = new Map<string, Tool>();

export function tool(name: string, description: string, inputSchema: Record<string, any>) {
  return (fn: ToolHandler): ToolHandler => {
    TOOLS.set(name, { name, description, input_schema: inputSchema, handler: fn });
    return fn;
  };
}

export function clampLimit(limit: number | null | undefined): number {
  if (limit === null || limit === undefined) return DEFAULT_LIMIT;
  if (limit <= 0) return DEFAULT_LIMIT;
  return Math.min(limit, HARD_LIMIT);
}

export function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8")
    .toString("base64url");
}

export function decodeCursor(cursor: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
}

export function byteLength(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

export function truncateText(s: unknown, n = COMPACT_VALUE_MAX): unknown {
  if (typeof s !== "string" || s.length <= n) return s;
  return s.slice(0, n) + `…[+${s.length - n} chars]`;
}

export function compactRecord(
  rec: Record<string, any>,
  file?: string | null,
  offset?: number | null,
  maxBytesPerField?: number | null,
): Record<string, any> {
  /** compact 模式：stack 折叠 top-1；小对象(<512B，如 DOMRect/TextMetrics/Error/ImageData)不截断，
   * 字符串超过 80 字符截断；若显式传入 maxBytesPerField === 0 则禁用值截断，
   * 传入正数则按该上限截断。保留 value_type/arg_types/argObjs/bufferSummary/rejected_reason/exception_detail。 */
  const out = { ...rec };
  const stack = out["stack"];
  if (Array.isArray(stack) && stack.length > 0) {
    out["stack"] = [stack[0]];
  }
  const noTrunc = maxBytesPerField === 0;
  const strCap = typeof maxBytesPerField === "number" && maxBytesPerField > 0
    ? maxBytesPerField
    : COMPACT_VALUE_MAX;
  const objCap = typeof maxBytesPerField === "number" && maxBytesPerField > 0
    ? maxBytesPerField
    : COMPACT_OBJECT_MAX;
  if (!noTrunc) {
    for (const k of ["value", "valueObj", "oldValue", "newValue", "raw", "rawHead"]) {
      if (k in out) {
        const v = out[k];
        if (typeof v === "string") {
          out[k] = truncateText(v, strCap);
        } else if (v !== null && typeof v === "object") {
          const s = JSON.stringify(v);
          if (s.length > objCap) {
            out[k] = truncateText(s, objCap);
          }
        }
      }
    }
  }
  if (file !== undefined && file !== null) out["_file"] = file;
  if (offset !== undefined && offset !== null) out["_offset"] = offset;
  return out;
}

// ---------------------------------------------------------------- P0-3 & T05: Shared Value Normalization + where / fields / max_bytes_per_field
export type JsonParseStatus =
  | "object"
  | "parsed_json"
  | "primitive"
  | "null"
  | "invalid_json"
  | "missing";

const JSON_STRING_CANDIDATE_FIELDS = new Set([
  "value", "oldValue", "newValue", "raw", "return_value", "payload", "args",
]);

/**
 * T05: Strict, side-effect-free JSON value normalizer (never executes code).
 * Parses strings starting with '{' or '[' via JSON.parse; distinguishes
 * valid JSON, invalid JSON, explicit null, primitive strings, and missing fields.
 */
export function parseAllowedJsonValue(raw: unknown): {
  parsed: unknown;
  status: JsonParseStatus;
} {
  if (raw === undefined) return { parsed: undefined, status: "missing" };
  if (raw === null) return { parsed: null, status: "null" };
  if (typeof raw === "object") return { parsed: raw, status: "object" };
  if (typeof raw !== "string") return { parsed: raw, status: "primitive" };

  const trimmed = raw.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
      trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const val = JSON.parse(trimmed);
      if (val === null) return { parsed: null, status: "null" };
      return { parsed: val, status: "parsed_json" };
    } catch {
      return { parsed: undefined, status: "invalid_json" };
    }
  }
  return { parsed: raw, status: "primitive" };
}

export interface DotPathResolution {
  value: unknown;
  status: "ok" | "null" | "missing" | "invalid_json";
}

/**
 * T05: Unified dot-path resolver shared across raw, aggregate (group_by), where, and fields.
 * Traverses both native objects and JSON-encoded string fields (e.g. MessageEvent.data `value.event`).
 */
export function resolveDotPath(obj: Record<string, any>, dotPath: string): DotPathResolution {
  if (dotPath in obj) {
    const v = obj[dotPath];
    if (v === undefined) return { value: undefined, status: "missing" };
    if (v === null) return { value: null, status: "null" };
    return { value: v, status: "ok" };
  }
  const parts = dotPath.split(".");
  let cur: any = obj;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (cur === null) return { value: null, status: i === parts.length ? "null" : "missing" };
    if (cur === undefined) return { value: undefined, status: "missing" };
    if (typeof cur === "string") {
      // Only parse when traversing deeper into an allowed JSON-carrying field or numeric array element
      const prevKey = i > 0 ? parts[i - 1] : "";
      if (JSON_STRING_CANDIDATE_FIELDS.has(prevKey) || i === 1 || /^\d+$/.test(prevKey)) {
        const res = parseAllowedJsonValue(cur);
        if (res.status === "invalid_json") return { value: undefined, status: "invalid_json" };
        if (res.status === "parsed_json" && res.parsed !== null && typeof res.parsed === "object") {
          cur = res.parsed;
        } else {
          return { value: undefined, status: "missing" };
        }
      } else {
        return { value: undefined, status: "missing" };
      }
    }
    if (typeof cur !== "object" || cur === null) return { value: undefined, status: "missing" };
    if (!(p in cur)) return { value: undefined, status: "missing" };
    cur = cur[p];
  }
  if (cur === undefined) return { value: undefined, status: "missing" };
  if (cur === null) return { value: null, status: "null" };
  return { value: cur, status: "ok" };
}

function getByDotPath(obj: Record<string, any>, dotPath: string): unknown {
  const r = resolveDotPath(obj, dotPath);
  return r.status === "ok" || r.status === "null" ? r.value : undefined;
}

function setByDotPath(target: Record<string, any>, dotPath: string, val: unknown): void {
  const parts = dotPath.split(".");
  let cur = target;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (typeof cur[k] !== "object" || cur[k] === null) cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = val;
}

function clampFieldValue(val: unknown, maxBytes: number): unknown {
  if (maxBytes <= 0) return val;
  if (typeof val === "string") {
    if (byteLength(val) <= maxBytes) return val;
    const sliced = Buffer.from(val, "utf8").subarray(0, maxBytes).toString("utf8");
    return `${sliced}…[truncated to ${maxBytes}B of ${byteLength(val)}B]`;
  }
  if (val !== null && typeof val === "object") {
    const s = JSON.stringify(val);
    if (byteLength(s) <= maxBytes) return val;
    return `${s.slice(0, maxBytes)}…[truncated JSON ${byteLength(s)}B]`;
  }
  return val;
}

/**
 * Simple `where` predicate filter for record/flow arrays.
 * Supports:
 * - `{ field: exactVal }` (equality)
 * - `{ field: { contains: "substr" } }` (substring match)
 * - `{ field: { in: [...] } }` (membership)
 * - `{ field: { gte: n, lte: m, ne: v } }`
 */
export function matchWhere(
  item: Record<string, any>,
  where?: Record<string, any> | null,
): boolean {
  if (!where || typeof where !== "object") return true;
  for (const [key, cond] of Object.entries(where)) {
    const val = getByDotPath(item, key);
    if (cond !== null && typeof cond === "object" && !Array.isArray(cond)) {
      if ("contains" in cond) {
        const hay = val !== null && typeof val === "object"
          ? JSON.stringify(val)
          : String(val ?? "");
        if (!hay.includes(String(cond.contains))) return false;
      }
      if ("regex" in cond) {
        const hay = val !== null && typeof val === "object"
          ? JSON.stringify(val)
          : String(val ?? "");
        try {
          if (!new RegExp(String(cond.regex)).test(hay)) return false;
        } catch {
          return false;
        }
      }
      if ("in" in cond && Array.isArray(cond.in)) {
        if (!cond.in.includes(val)) return false;
      }
      if ("ne" in cond) {
        if (val === cond.ne) return false;
      }
      if ("gte" in cond) {
        if (typeof val !== "number" || val < Number(cond.gte)) return false;
      }
      if ("lte" in cond) {
        if (typeof val !== "number" || val > Number(cond.lte)) return false;
      }
      if ("gt" in cond) {
        if (typeof val !== "number" || val <= Number(cond.gt)) return false;
      }
      if ("lt" in cond) {
        if (typeof val !== "number" || val >= Number(cond.lt)) return false;
      }
      if ("eq" in cond) {
        if (val !== cond.eq) return false;
      }
    } else if (Array.isArray(cond)) {
      if (!cond.includes(val)) return false;
    } else {
      if (val !== cond) return false;
    }
  }
  return true;
}

export function applyWhere<T extends Record<string, any>>(
  items: T[],
  where?: Record<string, any> | null,
): T[] {
  if (!where || typeof where !== "object" || Object.keys(where).length === 0) return items;
  return items.filter((item) => matchWhere(item, where));
}

function deleteByDotPath(target: Record<string, any>, dotPath: string): void {
  if (!dotPath.includes(".")) {
    delete target[dotPath];
    return;
  }
  const parts = dotPath.split(".");
  let cur: any = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (typeof cur !== "object" || cur === null) return;
    cur = cur[parts[i]];
  }
  if (typeof cur === "object" && cur !== null) {
    delete cur[parts[parts.length - 1]];
  }
}

export function projectObject(
  obj: Record<string, any>,
  fields?: string[] | null,
  maxBytesPerField?: number | null,
  excludeFields?: string[] | null,
): Record<string, any> {
  const cap = typeof maxBytesPerField === "number" && maxBytesPerField > 0 ? maxBytesPerField : 0;
  const hasExclude = Array.isArray(excludeFields) && excludeFields.length > 0;
  let out: Record<string, any>;
  if (Array.isArray(fields) && fields.length > 0) {
    out = {};
    for (const f of fields) {
      const v = getByDotPath(obj, f);
      if (v !== undefined) {
        setByDotPath(out, f, cap > 0 ? clampFieldValue(v, cap) : v);
      }
    }
  } else if (cap > 0) {
    out = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = clampFieldValue(v, cap);
    }
  } else if (hasExclude) {
    out = { ...obj };
  } else {
    return obj;
  }
  if (hasExclude) {
    for (const ef of excludeFields!) {
      deleteByDotPath(out, ef);
    }
  }
  return out;
}

export function projectItems(
  items: Array<Record<string, any>>,
  fields?: string[] | null,
  maxBytesPerField?: number | null,
  excludeFields?: string[] | null,
): Array<Record<string, any>> {
  const hasFields = Array.isArray(fields) && fields.length > 0;
  const hasCap = typeof maxBytesPerField === "number" && maxBytesPerField > 0;
  const hasExclude = Array.isArray(excludeFields) && excludeFields.length > 0;
  if (!hasFields && !hasCap && !hasExclude) return items;
  return items.map((it) => projectObject(it, fields, maxBytesPerField, excludeFields));
}

// ---------------------------------------------------------------- P0-3 & P2-5: Budget & Overflow Hints
export interface ResultBudgetOptions {
  traceRoot?: string;
  toolName?: string;
  maxBytes?: number;
}

function measureTopFields(obj: unknown): Array<{ field: string; bytes: number }> {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const entries: Array<{ field: string; bytes: number }> = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    try {
      entries.push({ field: k, bytes: byteLength(JSON.stringify(v)) });
    } catch { /* ignore */ }
  }
  return entries.sort((a, b) => b.bytes - a.bytes).slice(0, 5);
}

export function enforceTextBudget(obj: unknown, opts?: ResultBudgetOptions): {
  structuredContent: unknown; truncated: boolean;
} {
  /** 响应文本超上限时截断 + 字段级体积归因 + 可选落盘 + jq/trace_query.py 命令提示。 */
  const maxBytes = opts?.maxBytes && opts.maxBytes > 1024 ? opts.maxBytes : MAX_TEXT_BYTES;
  const text = renderText(obj);
  const totalBytes = byteLength(text);
  if (totalBytes <= maxBytes) {
    return { structuredContent: obj, truncated: false };
  }

  const largestFields = measureTopFields(obj);
  let savedPath: string | null = null;
  if (opts?.traceRoot) {
    try {
      const dir = path.join(opts.traceRoot, "_mcp_overflow");
      fs.mkdirSync(dir, { recursive: true });
      const tag = (opts.toolName || "result").replace(/[^a-zA-Z0-9_-]/g, "_");
      savedPath = path.join(dir, `${tag}_${Date.now()}.json`);
      fs.writeFileSync(savedPath, text, "utf8");
    } catch {
      savedPath = null;
    }
  }

  const topField = largestFields[0]?.field || "records";
  const commands: Record<string, string> = {};
  if (savedPath) {
    commands["jq_keys"] = `jq 'keys' "${savedPath}"`;
    commands["jq_slice"] = `jq '.${topField}[:10]' "${savedPath}"`;
  }
  if (opts?.traceRoot) {
    commands["trace_query_search"] =
      `python3 scripts/trace_query.py search "${opts.traceRoot}" --query "<keyword>" --limit 30`;
    commands["trace_query_index"] =
      `python3 scripts/trace_query.py index "${opts.traceRoot}" --url "<substr>"`;
  }

  const previewCap = Math.min(maxBytes, 16384);
  return {
    structuredContent: {
      truncated: true,
      truncated_reason: `serialized response (${totalBytes} bytes) exceeded budget (${maxBytes} bytes)`,
      total_bytes: totalBytes,
      budget_bytes: maxBytes,
      largest_fields: largestFields,
      ...(savedPath ? { saved_path: savedPath } : {}),
      hint:
        "Small-output-first workflow: get_summary -> get_api_footprint / get_records(mode='aggregate') / list_scripts -> single detail. " +
        "Pass fields:[...], max_bytes_per_field, where:{...}, smaller limit, or body:'save' to stay under budget.",
      ...(Object.keys(commands).length > 0 ? { inspect_commands: commands } : {}),
      partial: text.slice(0, previewCap),
    },
    truncated: true,
  };
}

export function renderText(obj: unknown): string {
  return JSON.stringify(obj, null, 1);
}

export function makeResult(obj: unknown, opts?: ResultBudgetOptions): Record<string, any> {
  /** MCP tool 返回：structuredContent(JSON) + text 渲染。 */
  const budget = enforceTextBudget(obj, opts);
  const finalObj = budget.truncated ? budget.structuredContent : obj;
  return { structuredContent: finalObj, text: renderText(finalObj) };
}
