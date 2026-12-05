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
import "./tools/cdp_tools";
import { version } from "./version";

export const PROTOCOL_VERSION = "2024-11-05";

/**
 * Pure factual reference returned in MCP InitializeResult.instructions:
 * describes every trace file/artifact produced under <trace_root>/, cross-file
 * correlation keys, trace profiles, and the full tool directory so the model
 * can independently decide how to inspect and combine them.
 */
export const SERVER_INSTRUCTIONS = [
  "TraceChrome MCP exposes kernel-level Chromium runtime traces recorded under each session's <trace_root>/ directory.",
  "",
  "## Trace Files Under <trace_root>/",
  "- `run.jsonl` (log='domtrace'): Blink/WebIDL host API log (`get`, `set`, `call`, `construct`, `context_init`, `promise_reaction`, `trace_init`, `stats`), covering DOM, WebCrypto, Canvas/WebGL/WebAudio, postMessage, XHR/fetch/WS calls, `atob`/`btoa`/`TextEncoder`/`TextDecoder`, `thisObj`/`valueObj`, `bufferSummary`, `stack`, `origin_call_id`, `context_id`. Tools: `get_records`, `get_summary`, `search_all`, `get_api_footprint`, `get_object_detail`, `get_canvas_sequences`, `get_messages`, `get_decision_probe`.",
  "- `jscall/trace_jscall_process_<pid>.jsonl` (log='jscall'): Per-PID JS execution log (`fun_call`, `call_aggregate`, `eval_call`, `reflect`, `intl_call`, `exception_throw`, `ws_bind`, `context_init`) with `call_id`, `parent_call_id`, `func_id`, `duration_us`. Tools: `get_records`, `get_roots`, `get_root_causes`, `get_call_tree`, `get_call_detail`, `get_calls_by_func`, `get_exceptions`, `search_all`.",
  "- `jscall/trace_jscall_process_<pid>.bin` (JSCT binary) & `jscall/trace_jscall_process_<pid>.dict.jsonl`: Binary enter/leave call slots (`call_id`, `parent`, `depth`, `duration_us`, `opcode`, `pc`) and `func_id -> {sha256, url, name, line, col}` symbol dictionary. Tools: `get_call_tree`, `get_call_detail`, `get_func_dict`.",
  "- `jscall/script_<sha256>_<len>.js` & `jscall/eval_<sha256>_<len>.js`: Captured static and dynamic (`eval` / `new Function`) JS source files. Tools: `list_scripts`, `get_script_source`, `snapshot_scripts`, `diff_sessions`.",
  "- `jscall/trace_jscall_process_<pid>.opcode.bin` (JSCO binary, `jscall-opcode` profile): Per-bytecode execution sidecar (`seq`, `call_id`, `func_id`, `opcode`, `pc`).",
  "- `algo/trace_algo_process_<pid>.jsonl` (log='algo', `algo` profile): Per-PID V8 Ignition operand-valued trace sharing the same `seq` space as `run.jsonl`: `algo_op` (Bitwise/Arith/BigInt/`Math.imul`/`str_concat`), `algo_table` (`GetKeyedProperty`/`SetKeyedProperty` S-Box/TypedArray/Array/String), `vm_dispatch` (`SwitchOnSmiNoFeedback`), `algo_anchor` (`JSON.stringify/parse`, `encode/decodeURIComponent`, `String.charCodeAt/codePointAt/fromCharCode/fromCodePoint`, `TypedArray.*`, `DataView.*`, `atob`/`btoa`, `TextEncoder`/`TextDecoder`), `net_sink`, `cookie_sink`, `ws_bind`. Buffers the latest 100k ops per thread (`MOZ_DOM_ALGO_RING=100000`, `0` for streaming; `MOZ_DOM_ALGO_URL` filters script URLs) and flushes on sinks, small turn-end, and browser close. Tools: `slice_algo_trace`, `get_records`, `search_all`.",
  "- `http_packet/*.json`: Per-request URLLoader HTTP records (URL, method, status, headers, timing, auto-decompressed response body, POST request body, `origin_pid`, `origin_call_id`, `request_kind`, `request_key`). Tools: `get_http_flows`, `get_request_detail`, `diff_sessions`, `wait_for`.",
  "- `websocket_handshake.jsonl` & `websocket_frames.jsonl`: WebSocket handshakes and frame payloads (`dir`, `opcode`, `fin`, `payload_len`, `payload_b64`). Tools: `get_websocket_handshakes`, `get_websocket_frames`.",
  "- `wasm/trace_wasm_process_<pid>.jsonl` & `wasm/*.wasm` (log='wasm'): Captured Wasm binaries (SHA256) and Wasm call / instruction / pre-post Linear Memory snapshots (`MOZ_DOM_WASM_MEM_BYTES`). Tools: `get_wasm`, `slice_algo_trace` (`mode='wasm_io'`), `get_records`, `snapshot_scripts`.",
  "- `cookie/trace_cookie_process_<pid>.jsonl` (log='cookie'): Document and HTTP cookie reads/writes (`SetCookieFromString`, `SetCookieFromHttp`, `GetCookiesString`). Tools: `get_records`, `search_all`.",
  "- `storage/trace_storage_process_<pid>.jsonl` (log='storage'): `localStorage`, `sessionStorage`, and `IndexedDB` operations. Tools: `get_records`, `search_all`.",
  "- `event/trace_event_process_<pid>.jsonl` (log='event'): DOM/UI/Message/Timer event registrations and dispatches (`eventId`, `target`, `listener`). Tools: `get_records`, `get_messages`, `search_all`.",
  "- `entropy/trace_entropy_process_<pid>.jsonl` (log='entropy'): Non-deterministic source reads (`Math.random`, `Date.now`, `performance.now`, `crypto.getRandomValues`, `crypto.randomUUID`). Tools: `get_records`, `search_all`.",
  "- `blobs/<sha256>.bin`: Raw binary buffers referenced by `bufferSummary.full_ref` (Canvas ImageData, ArrayBuffer/TypedArray, WebAudio/WebGL). Tools: `get_blob`, `get_canvas_sequences`.",
  "- `debugger/logpoints.jsonl`: Server-side CDP Debugger logpoint sampling hits (`hit_index`, `logpoint_id`, `target_id`, `location`, `values`, `scope`, `stack`). Tool: `debugger_logpoints`.",
  "- `instrumented_interfaces.json` & `chrome.log`: Hooked WebIDL interface inventory and Chromium stdout/stderr log.",
  "",
  "## Cross-File Correlation Keys",
  "- `pid`: Renderer process identifier; `seq`, `call_id`, and `func_id` are scoped per `pid`.",
  "- `seq`: Monotonic sequence number shared across `run.jsonl`, `algo/`, `wasm/`, `cookie/`, `storage/`, `event/`, and `entropy/` within the same `pid`.",
  "- `origin_call_id` / `call_id`: Links DOM, HTTP (`origin_pid` + `origin_call_id`), WebSocket, cookie, and algo records to JS calls in `jscall/`.",
  "- `func_id`: Maps calls and algo records to `{sha256, url, name, line, col}` in `jscall/*.dict.jsonl`.",
  "- `context_id`: Identifies each execution realm (Window, iframe, DedicatedWorker/ServiceWorker).",
  "- `target_id`: CDP target identifier for main page, cross-origin iframes, Web Workers, and Service Workers (`list_targets`, `eval_js`, `browser_navigate`, `set_fetch_rules`, `debugger_logpoints`).",
  "- `request_key`: Identifies an HTTP flow in `get_http_flows`, `get_request_detail`, and `slice_algo_trace`.",
  "",
  "## Profiles (`browser_start.trace_profile`)",
  "- `full` (default): All channels enabled (DOM, jscall, HTTP, WS, Wasm, cookie, storage, event, entropy, blobs).",
  "- `algo`: `full` + V8 Ignition operand-valued ops/S-Box/VM-dispatch/codec anchors (`algo/`) with V8 JIT disabled (`--no-sparkplug --no-maglev --no-turbofan`).",
  "- `network`: `jscall` + HTTP + WebSocket; `wasm`: `jscall` + Wasm; `jscall`: DOM + JS call tree/dict/sources; `dom`: DOM + event + storage + cookie; `minimal`: DOM get/set only; `jscall-opcode`: `jscall` + per-bytecode JSCO sidecar.",
  "",
  "## Tool Directory (39 Tools)",
  "- Browser, Targets & Session: `browser_start`, `browser_navigate`, `eval_js`, `list_targets`, `wait_for`, `set_trace_config`, `browser_status`, `browser_stop`, `list_sessions`, `get_session_status`, `cleanup_session`.",
  "- Interception & Live Sampling: `set_fetch_rules`, `debugger_logpoints`.",
  "- Summary & Query: `get_summary`, `get_records`, `search_all`, `diff_sessions`.",
  "- Network & WebSocket: `get_http_flows`, `get_request_detail`, `get_websocket_handshakes`, `get_websocket_frames`.",
  "- Scripts, Calls & Exceptions: `list_scripts`, `get_script_source`, `snapshot_scripts`, `get_func_dict`, `get_roots`, `get_root_causes`, `get_call_tree`, `get_call_detail`, `get_calls_by_func`, `get_exceptions`.",
  "- DOM, Realms, Media & Binary: `get_api_footprint`, `get_object_detail`, `get_messages`, `get_canvas_sequences`, `get_decision_probe`, `get_blob`.",
  "- Algorithm & Wasm: `slice_algo_trace`, `get_wasm`.",
].join("\n");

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
            instructions: SERVER_INSTRUCTIONS,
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
