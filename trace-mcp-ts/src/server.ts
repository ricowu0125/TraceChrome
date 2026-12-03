/** MCP server（设计文档 §2）—— stdio JSON-RPC 2.0 薄层（依赖决策 b：
 * 手写薄 MCP 层。@modelcontextprotocol/sdk 全版本 engines node>=18，
 * 本仓 Node 16 硬约束 → 不可用；协议面 initialize/tools-list/tools-call/
 * notifications 本来就薄，与 Python 版 server.py 的回调结构同构）。
 *
 * transport 与工具逻辑分离（M5-3 Electron 壳 HTTP transport 的模块边界）：
 *  - McpServerCore：method 分发（transport 无关，可被 stdio/in-process 复用）
 *  - StdioTransport：stdin/stdout 行分帧
 *
 * 同步直调入口 callToolSync 供单测 / e2e 脚本绕过 MCP 层直接驱动 handler。
 */
import * as readline from "readline";
import { SessionManager, McpRequestContext, runWithMcpContext } from "./session";
import { TOOLS, ToolError } from "./tools/common";
// tool 模块 side-effect 导入（注册 TOOLS——与 Python server.py 的 bind import 同构）
import "./tools/control";
import "./tools/trace";
import "./tools/net";
import "./tools/session_tools";
import "./tools/wasm";
import "./tools/analysis";
import { version } from "./version";

export const PROTOCOL_VERSION = "2024-11-05";

export interface JsonRpcRequest {
  jsonrpc: string;
  id?: number | string | null;
  method: string;
  params?: Record<string, unknown> | null;
}

export interface JsonRpcResponse {
  jsonrpc: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class McpServerCore {
  readonly serverName: string;
  readonly version: string;
  mgr: SessionManager;

  constructor(mgr: SessionManager, serverName = "trace-mcp") {
    this.mgr = mgr;
    this.serverName = serverName;
    this.version = version;
  }

  listTools() {
    return [...TOOLS.values()].map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.input_schema,
    }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{
    content: Array<{ type: string; text: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  }> {
    const t = TOOLS.get(name);
    if (t === undefined) {
      return {
        content: [{ type: "text", text: `unknown tool '${name}'` }],
        isError: true,
      };
    }
    try {
      const res = await t.handler({ ...args }, this.mgr);
      const out: {
        content: Array<{ type: string; text: string }>;
        structuredContent?: unknown;
        isError?: boolean;
      } = { content: [{ type: "text", text: String(res["text"] ?? "") }] };
      if (res["structuredContent"] !== undefined && res["structuredContent"] !== null) {
        out.structuredContent = res["structuredContent"];
      }
      return out;
    } catch (e) {
      if (e instanceof ToolError) {
        return { content: [{ type: "text", text: e.message }], isError: true };
      }
      const name2 = (e as Error).constructor?.name || (e as Error).name || "Error";
      return {
        content: [{ type: "text", text: `${name2}: ${(e as Error).message}` }],
        isError: true,
      };
    }
  }

  /** transport 无关分发。notification（无 id）→ null。 */
  async dispatch(msg: JsonRpcRequest, ctx?: McpRequestContext): Promise<JsonRpcResponse | null> {
    if (msg.id === undefined || msg.id === null) {
      return null; // notification
    }
    const id = msg.id;
    try {
      if (msg.method === "initialize") {
        return {
          jsonrpc: "2.0", id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: this.serverName, version: this.version },
          },
        };
      }
      if (msg.method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: this.listTools() } };
      }
      if (msg.method === "tools/call") {
        const p = (msg.params || {}) as { name?: string; arguments?: Record<string, unknown> };
        const res = await runWithMcpContext(ctx || {}, () => this.callTool(String(p.name), p.arguments || {}));
        const result: Record<string, unknown> = { content: res.content };
        if (res.structuredContent !== undefined) {
          result["structuredContent"] = res.structuredContent;
        }
        if (res.isError) result["isError"] = true;
        return { jsonrpc: "2.0", id, result };
      }
      if (msg.method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      return {
        jsonrpc: "2.0", id,
        error: { code: -32601, message: `method not found: ${msg.method}` },
      };
    } catch (e) {
      return {
        jsonrpc: "2.0", id,
        error: { code: -32603, message: `internal error: ${(e as Error).message}` },
      };
    }
  }
}

// ---------------------------------------------------------------- stdio
export function runStdio(core: McpServerCore): Promise<void> {
  /** LSP 式分帧：Content-Length 头 + \r\n\r\n + JSON（mcp SDK stdio 同款）。
   * 另兼容 line-delimited JSON（自测原始帧模式）。stdin EOF → 干净退出。 */
  return new Promise((resolve) => {
    let buffer = "";
    let framing: "line" | "content-length" | null = null;

    const handleRaw = (chunk: string) => {
      buffer += chunk;
      if (framing === "content-length") {
        pumpContentLength();
      } else if (framing === "line") {
        pumpLines();
      } else {
        detectFraming();
      }
    };

    const detectFraming = () => {
      // 首个非空白字符是 { → line 模式；是 C（Content-Length）→ 帧模式
      const trimmed = buffer.replace(/^\s+/, "");
      if (trimmed.startsWith("{")) {
        framing = "line";
        pumpLines();
      } else if (/^Content-Length:/i.test(trimmed)) {
        framing = "content-length";
        pumpContentLength();
      }
    };

    const pumpLines = () => {
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (line.trim()) handleFrame(line);
      }
    };

    const pumpContentLength = () => {
      while (true) {
        const sep = buffer.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const m = /^Content-Length:\s*(\d+)/i.exec(buffer);
        if (!m) {
          // 头损坏 → 丢一段
          buffer = buffer.slice(sep + 4);
          continue;
        }
        const len = parseInt(m[1], 10);
        const bodyStart = sep + 4;
        if (buffer.length < bodyStart + len) return;
        const body = buffer.slice(bodyStart, bodyStart + len);
        buffer = buffer.slice(bodyStart + len);
        if (body.trim()) handleFrame(body);
      }
    };

    const handleFrame = (body: string) => {
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(body);
      } catch {
        return; // 无效帧丢弃
      }
      if (msg === null || typeof msg !== "object" || msg["method"] === undefined) {
        return; // 响应/杂帧：server 不处理
      }
      inflight++;
      void core.dispatch(msg).then((resp) => {
        if (resp !== null) writeResponse(resp); // notification → 不回
      }).catch(() => { /* dispatch 已兜内部错误 */ })
        .finally(() => { inflight--; });
    };

    const writeResponse = (resp: JsonRpcResponse) => {
      const json = JSON.stringify(resp);
      if (framing === "content-length") {
        process.stdout.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
      } else {
        process.stdout.write(json + "\n");
      }
    };

    let inflight = 0;
    const settle = () => {
      // stdin EOF 后等在途响应写完再退出（避免 exit 截断未 flush 的响应）
      if (inflight <= 0) {
        resolve();
        return;
      }
      const t = setTimeout(settle, 10);
      t.unref?.();
    };

    process.stdin.on("data", (d: Buffer) => handleRaw(d.toString("utf8")));
    // stdin 挂起（pty/管道保持）时不阻塞退出
    process.stdin.on("end", settle);
    process.stdin.on("error", () => resolve());
  });
}

export async function callToolSync(
  mgr: SessionManager, name: string, args: Record<string, unknown>,
): Promise<Record<string, any>> {
  /** 同步直调（单测 / e2e 脚本 / 原始 JSON-RPC 自测用）。ToolError → {error}。 */
  const t = TOOLS.get(name);
  if (t === undefined) {
    return { error: `unknown tool '${name}'` };
  }
  try {
    return await t.handler({ ...(args || {}) }, mgr);
  } catch (e) {
    if (e instanceof ToolError) {
      return { error: e.message };
    }
    const name2 = (e as Error).constructor?.name || (e as Error).name || "Error";
    return { error: `${name2}: ${(e as Error).message}` };
  }
}

export function main(): void {
  const mgr = new SessionManager();
  const core = new McpServerCore(mgr);
  void runStdio(core).then(() => process.exit(0));
}
