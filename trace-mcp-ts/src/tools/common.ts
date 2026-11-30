/** 工具注册表 + 公共约束（设计文档 §4 / §7.3）——Python 版 1:1 移植。
 *
 * 分页硬上限 500 条 / 单响应文本 256KB；compact 截断 value/stack（80 字符 /
 * top-1 帧）+ truncated 标记；返回 structuredContent（JSON）+ 文本渲染。
 *
 * handler 双态：同步或 async（CDP 面）——callToolSync 统一 await。
 */
export const HARD_LIMIT = 500;
export const DEFAULT_LIMIT = 50;
export const MAX_TEXT_BYTES = 256 * 1024;
export const COMPACT_VALUE_MAX = 80;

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
  rec: Record<string, any>, file?: string | null, offset?: number | null,
): Record<string, any> {
  /** compact 模式：stack 折叠 top-1、value/valueObj 截 80 字符、附 _file/_offset。 */
  const out = { ...rec };
  const stack = out["stack"];
  if (Array.isArray(stack) && stack.length > 0) {
    out["stack"] = [stack[0]];
  }
  for (const k of ["value", "valueObj", "oldValue", "newValue", "raw", "rawHead"]) {
    if (k in out) {
      const v = out[k];
      if (typeof v === "string") {
        out[k] = truncateText(v);
      } else if (v !== null && typeof v === "object") {
        out[k] = truncateText(JSON.stringify(v));
      }
    }
  }
  if (file !== undefined && file !== null) out["_file"] = file;
  if (offset !== undefined && offset !== null) out["_offset"] = offset;
  return out;
}

export function enforceTextBudget(obj: unknown): {
  structuredContent: unknown; truncated: boolean;
} {
  /** 响应文本超 256KB 时截断 + truncated 标记 + 收窄提示。 */
  const text = renderText(obj);
  if (byteLength(text) <= MAX_TEXT_BYTES) {
    return { structuredContent: obj, truncated: false };
  }
  return {
    structuredContent: {
      truncated: true,
      hint: "response exceeded 256KB; narrow filters or reduce limit",
      partial: text.slice(0, MAX_TEXT_BYTES),
    },
    truncated: true,
  };
}

export function renderText(obj: unknown): string {
  return JSON.stringify(obj, null, 1);
}

export function makeResult(obj: unknown): Record<string, any> {
  /** MCP tool 返回：structuredContent(JSON) + text 渲染。 */
  const budget = enforceTextBudget(obj);
  const finalObj = budget.truncated ? budget.structuredContent : obj;
  return { structuredContent: finalObj, text: renderText(finalObj) };
}
