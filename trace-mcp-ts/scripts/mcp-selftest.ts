/** MCP 协议面自测（mcp_selftest.py 翻译）：stdio JSON-RPC 2.0 原始帧。
 *
 * 不依赖真 MCP host：直接向 trace-mcp-ts 进程的 stdin 写 initialize /
 * tools/list / tools/call 帧，读 stdout 校验响应。双帧模式各跑一遍：
 * line-delimited 与 Content-Length 分帧（自测自身先跑 line，再 spawn 一次
 * 跑 content-length——TS server 自动探测两种）。
 */
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

interface Check { check: string; ok: boolean; detail: string }

const HERE = path.dirname(__filename);
const ROOT = path.resolve(HERE, "..", "..");
const SERVER = path.join(ROOT, "dist", "server-main.js");

function frameLine(obj: unknown): string {
  return JSON.stringify(obj) + "\n";
}

interface Proc {
  proc: cp.ChildProcess;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<any>;
  notify(method: string): void;
  close(): Promise<number | null>;
}

function spawnServer(mode: "line" | "content-length"): Proc {
  const env = { ...process.env };
  env.TRACE_MCP_ROOT = env.TRACE_MCP_ROOT ||
    "/tmp/trace-mcp-ts-selftest";
  fs.mkdirSync(String(env.TRACE_MCP_ROOT), { recursive: true });
  const proc = cp.spawn(process.execPath, [SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
    cwd: ROOT,
  });
  let buf = "";
  const pending = new Map<number, (msg: any) => void>();
  proc.stdout!.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    while (true) {
      let body: string | null = null;
      if (mode === "content-length") {
        // 注意 Content-Length 是字节数；buf 是 JS 字符串（非 ASCII 时 code point
        // 数 < 字节数）。用 Buffer 计数解析。
        const b = Buffer.from(buf, "utf8");
        const sep = b.indexOf("\r\n\r\n");
        if (sep < 0) {
          // 头可能跨 chunk：保留最后 3 字节余量
          if (b.length > 3) buf = b.slice(b.length - 3).toString("utf8");
          break;
        }
        const m = /Content-Length:\s*(\d+)/i.exec(b.slice(0, sep).toString("utf8"));
        if (!m) {
          buf = b.slice(sep + 4).toString("utf8");
          continue;
        }
        const len = parseInt(m[1], 10);
        const start = sep + 4;
        if (b.length < start + len) break;
        body = b.slice(start, start + len).toString("utf8");
        buf = b.slice(start + len).toString("utf8");
      } else {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        body = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
      }
      if (body.trim()) {
        try {
          const msg = JSON.parse(body);
          if (msg["id"] !== undefined && pending.has(msg["id"])) {
            pending.get(msg["id"])!(msg);
            pending.delete(msg["id"]);
          }
        } catch { /* 杂帧丢弃 */ }
      }
    }
  });
  let stderrTail = "";
  proc.stderr!.on("data", (d: Buffer) => { stderrTail += d.toString("utf8"); });

  let nextId = 0;
  const write = (obj: unknown) => {
    const json = JSON.stringify(obj);
    if (mode === "content-length") {
      proc.stdin!.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
    } else {
      proc.stdin!.write(json + "\n");
    }
  };
  return {
    proc,
    request(method: string, params?: unknown, timeoutMs = 30000): Promise<any> {
      const rid = ++nextId;
      const payload: Record<string, unknown> = {
        jsonrpc: "2.0", id: rid, method,
      };
      if (params !== undefined) payload["params"] = params;
      const p = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`${method} timed out`)), timeoutMs);
        pending.set(rid, (msg) => { clearTimeout(timer); resolve(msg); });
      });
      write(payload);
      return p;
    },
    notify(method: string): void {
      const json = JSON.stringify({ jsonrpc: "2.0", method });
      if (mode === "content-length") {
        proc.stdin!.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
      } else {
        proc.stdin!.write(json + "\n");
      }
    },
    close(): Promise<number | null> {
      return new Promise((resolve) => {
        proc.stdin!.end();
        const t = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve(proc.exitCode);
        }, 5000);
        proc.on("exit", (rc) => {
          clearTimeout(t);
          resolve(rc);
        });
      });
    },
  };
}

async function runSuite(mode: "line" | "content-length", results: Check[]): Promise<void> {
  const check = (name: string, cond: boolean, detail = "") => {
    results.push({ check: `[${mode}] ${name}`, ok: cond, detail });
    console.log(`${cond ? "PASS" : "FAIL"}  [${mode}] ${name}` + (detail ? `  [${detail}]` : ""));
  };

  const srv = spawnServer(mode);
  try {
    // --- initialize ---
    const init = await srv.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "selftest", version: "0" },
    });
    const serverName = init?.result?.serverInfo?.name;
    check("initialize → serverInfo.name == trace-mcp",
      serverName === "trace-mcp",
      JSON.stringify(init?.result?.serverInfo ?? {}));
    srv.notify("notifications/initialized");

    // --- tools/list ---
    const tl = await srv.request("tools/list");
    const names: string[] = (tl?.result?.tools || []).map((t: any) => t.name);
    const expectSubset = new Set([
      "browser_start", "browser_stop", "browser_navigate", "eval_js",
      "set_trace_config", "browser_status",
      "get_summary", "get_records", "get_script_source",
      "get_call_tree", "get_call_detail", "get_func_dict",
      "get_http_flows", "get_request_detail",
      "get_websocket_frames", "get_websocket_handshakes", "get_wasm",
      "list_sessions", "get_session_status", "wait_for", "cleanup_session",
    ]);
    const allPresent = [...expectSubset].every((n) => names.includes(n));
    check("tools/list = 21 tools (MCP-1 subset + tree/net/wasm)",
      allPresent && names.length >= 15,
      `${names.length} tools: ${names.sort().join(", ")}`);
    const schemasOk = (tl?.result?.tools || []).every(
      (t: any) => t.inputSchema && typeof t.inputSchema === "object" &&
        t.inputSchema.type === "object");
    check("tools/list all inputSchema object-typed", schemasOk);

    // --- tools/call: list_sessions（无副作用）---
    const ls = await srv.request("tools/call", { name: "list_sessions", arguments: {} });
    const lsText = ls?.result?.content?.[0]?.text ?? "";
    check("tools/call list_sessions returns JSON",
      lsText.trim().startsWith("{"), lsText.slice(0, 80));
    check("tools/call list_sessions carries structuredContent",
      ls?.result?.structuredContent !== undefined);

    // --- tools/call: get_records（无 session → 干净错误）---
    const bad = await srv.request("tools/call", {
      name: "get_records", arguments: { session_id: "no-such" },
    });
    const isErr = !!bad?.error || bad?.result?.isError === true;
    check("tools/call unknown session → clean error (no crash)", isErr,
      JSON.stringify(bad?.error ?? bad?.result?.content?.[0] ?? "").slice(0, 120));

    // --- tools/call: unknown tool ---
    const unk = await srv.request("tools/call", { name: "nope", arguments: {} });
    const unkErr = !!unk?.error || unk?.result?.isError === true;
    check("tools/call unknown tool → error result (no crash)", unkErr,
      JSON.stringify(unk?.error ?? unk?.result?.content?.[0] ?? "").slice(0, 120));
  } finally {
    const rc = await srv.close();
    check("server exits cleanly on stdin EOF", rc === 0 || rc === null, `rc=${rc}`);
  }
}

async function main(): Promise<number> {
  const results: Check[] = [];
  await runSuite("line", results);
  await runSuite("content-length", results);
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-ts-selftest-"));
  const outPath = path.join(outDir, "mcp_selftest.out.json");
  fs.writeFileSync(outPath, JSON.stringify(results, null, 1), "utf8");
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} checks passed → ${outPath}`);
  return passed === results.length ? 0 : 1;
}

if (require.main === module) {
  void main().then((rc) => process.exit(rc));
}
export { main as selftestMain };
