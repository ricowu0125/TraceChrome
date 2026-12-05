/** Unit tests for the streamable-HTTP transport around McpServerCore. */
import test from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as http from "http";
import { SessionManager } from "../src/session";
import { McpServerCore } from "../src/server";
import { startHttpTransport } from "../src/http-transport";

test("http-transport: full MCP face over HTTP", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rt-http-"));
  const mgr = new SessionManager(tmp, "/nonexistent/chrome");
  const core = new McpServerCore(mgr, "trace-test");
  const handle = await startHttpTransport(core, { logger: () => {} });
  const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ } };

  await t.test("GET /mcp health", async () => {
    const r = await req(handle.port, "GET", "/mcp");
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.ok, true);
    assert.equal(body.server, "trace-test");
    assert.equal(body.protocol, "2025-03-26");
  });

  await t.test("initialize mints Mcp-Session-Id", async () => {
    const r = await req(handle.port, "POST", "/mcp", {
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t" } },
    });
    assert.equal(r.status, 200);
    assert.ok(r.headers["mcp-session-id"], "session header present");
    const body = JSON.parse(r.body);
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.id, 1);
    assert.equal(body.result.serverInfo.name, "trace-test");
    assert.equal(typeof body.result.instructions, "string");
    for (const token of ["run.jsonl", "jscall/", "algo/", "http_packet/", "wasm/", "blobs/", "debugger/logpoints.jsonl", "slice_algo_trace", "list_targets", "set_fetch_rules", "debugger_logpoints"]) {
      assert.ok(body.result.instructions.includes(token), `instructions should describe ${token}`);
    }
  });

  let sessionId = "";

  await t.test("initialize returns usable session", async () => {
    const r = await req(handle.port, "POST", "/mcp", {
      jsonrpc: "2.0", id: 10, method: "initialize",
    });
    sessionId = String(r.headers["mcp-session-id"]);
    assert.match(sessionId, /^[0-9a-f-]{36}$/);
  });

  await t.test("tools/list returns 39 tools with schemas", async () => {
    const r = await req(handle.port, "POST", "/mcp", {
      jsonrpc: "2.0", id: 2, method: "tools/list",
    }, sessionId);
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    const tools = body.result.tools as Array<{ name: string }>;
    assert.equal(tools.length, 39, `expected 39 tools, got ${tools.length}`);
    const names = new Set(tools.map((t2) => t2.name));
    for (const expect of [
      "list_targets", "set_fetch_rules", "debugger_logpoints",
      "browser_start", "browser_stop", "get_call_tree", "get_summary", "list_sessions",
      "get_api_footprint", "list_scripts", "get_roots", "get_root_causes",
      "get_exceptions", "diff_sessions", "get_messages", "snapshot_scripts",
      "get_blob", "get_canvas_sequences", "get_decision_probe",
      "get_calls_by_func", "search_all", "get_object_detail", "slice_algo_trace",
    ]) {
      assert.ok(names.has(expect), `tool ${expect} present`);
    }
  });

  await t.test("tools/call unknown tool -> isError (not HTTP error)", async () => {
    const r = await req(handle.port, "POST", "/mcp", {
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "no_such_tool", arguments: {} },
    }, sessionId);
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /unknown tool/);
  });

  await t.test("tools/call list_sessions works (no chrome needed)", async () => {
    const r = await req(handle.port, "POST", "/mcp", {
      jsonrpc: "2.0", id: 4, method: "tools/call",
      params: { name: "list_sessions", arguments: {} },
    }, sessionId);
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.ok(Array.isArray(body.result.content));
    const sc = JSON.parse(body.result.content[0].text);
    assert.ok(Array.isArray(sc.sessions));
  });

  await t.test("ping", async () => {
    const r = await req(handle.port, "POST", "/mcp", {
      jsonrpc: "2.0", id: 5, method: "ping",
    });
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(r.body).result, {});
  });

  await t.test("notification -> 202 no body", async () => {
    const r = await req(handle.port, "POST", "/mcp", {
      jsonrpc: "2.0", method: "notifications/initialized",
    });
    assert.equal(r.status, 202);
    assert.equal(r.body, "");
  });

  await t.test("unknown method -> -32601", async () => {
    const r = await req(handle.port, "POST", "/mcp", {
      jsonrpc: "2.0", id: 6, method: "resources/list",
    });
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.error.code, -32601);
  });

  await t.test("bad JSON -> 400", async () => {
    const r = await raw(handle.port, {
      method: "POST", path: "/mcp",
      headers: {
        "content-type": "application/json", accept: "application/json",
        "mcp-session-id": sessionId,
      },
    }, "{nope");
    assert.equal(r.status, 400);
  });

  await t.test("batch array -> 400 mentioning batch", async () => {
    const r = await req(handle.port, "POST", "/mcp", [1, 2]);
    assert.equal(r.status, 400);
    assert.match(r.body, /batch/);
  });

  await t.test("object without method -> 400", async () => {
    const r = await req(handle.port, "POST", "/mcp", { jsonrpc: "2.0", id: 1 });
    assert.equal(r.status, 400);
    assert.match(r.body, /not a JSON-RPC request/);
  });

  await t.test("wrong Accept -> 406", async () => {
    const r = await raw(handle.port, {
      method: "POST", path: "/mcp",
      headers: { "content-type": "application/json", accept: "text/plain" },
    });
    assert.equal(r.status, 406);
  });

  await t.test("wrong content-type -> 415", async () => {
    const r = await raw(handle.port, {
      method: "POST", path: "/mcp",
      headers: { "content-type": "text/plain", accept: "application/json" },
    });
    assert.equal(r.status, 415);
  });

  await t.test("oversized body -> 413", async () => {
    const big = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping", pad: "x".repeat(9 * 1024 * 1024) });
    const r = await raw(handle.port, {
      method: "POST", path: "/mcp",
      headers: { "content-type": "application/json", accept: "application/json" },
    }, big);
    assert.equal(r.status, 413);
  });

  await t.test("unknown session id -> 404", async () => {
    const r = await req(handle.port, "POST", "/mcp", {
      jsonrpc: "2.0", id: 11, method: "tools/list",
    }, "not-a-session-we-issued");
    assert.equal(r.status, 404);
  });

  await t.test("unknown path -> 404, wrong method -> 405", async () => {
    let r = await req(handle.port, "GET", "/other");
    assert.equal(r.status, 404);
    r = await req(handle.port, "DELETE", "/mcp");
    assert.equal(r.status, 405);
  });

  await t.test("CORS: localhost origin echoed, foreign origin not", async () => {
    const r1 = await raw(handle.port, {
      method: "POST", path: "/mcp",
      headers: {
        "content-type": "application/json", accept: "application/json",
        origin: "http://localhost:5173",
      },
    }, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    assert.equal(r1.headers["access-control-allow-origin"], "http://localhost:5173");

    const r2 = await raw(handle.port, {
      method: "POST", path: "/mcp",
      headers: {
        "content-type": "application/json", accept: "application/json",
        origin: "https://evil.example.com",
      },
    }, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    assert.equal(r2.headers["access-control-allow-origin"], undefined);
    assert.equal(r2.status, 200);
  });

  await t.test("OPTIONS preflight allowed for localhost", async () => {
    const r = await raw(handle.port, {
      method: "OPTIONS", path: "/mcp",
      headers: { origin: "http://127.0.0.1:3000", "access-control-request-method": "POST" },
    });
    assert.equal(r.status, 204);
    assert.ok(r.headers["access-control-allow-methods"]);
  });

  await t.test("bound to 127.0.0.1 only", async () => {
    const nonLoopback = await findNonLoopbackAddr();
    if (nonLoopback) {
      await assert.rejects(
        () => rawRequest({ host: nonLoopback, port: handle.port, method: "GET", path: "/mcp" }),
        /ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT/,
      );
    }
  });

  await t.test("close() terminates the listener", async () => {
    await handle.close();
    await assert.rejects(
      () => rawRequest({
        host: "127.0.0.1", port: handle.port, method: "GET", path: "/mcp", agent: false,
      }),
      /ECONNREFUSED/,
    );
  });

  cleanup();
});

interface Resp { status: number; headers: http.IncomingHttpHeaders; body: string }

function raw(
  port: number,
  options: http.RequestOptions,
  body?: string,
): Promise<Resp> {
  return rawRequest({ ...options, port, host: "127.0.0.1" }, body);
}

function rawRequest(options: http.RequestOptions, body?: string): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const r = http.request(options, (res) => {
      let data = "";
      res.on("data", (c: Buffer) => { data += c.toString("utf8"); });
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: data }));
    });
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

function req(
  port: number, method: string, urlPath: string,
  json?: unknown, sessionId?: string,
): Promise<Resp> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const body = json === undefined ? undefined : JSON.stringify(json);
  return raw(port, { method, path: urlPath, headers }, body);
}

async function findNonLoopbackAddr(): Promise<string | null> {
  const osmod = await import("os");
  for (const ifaces of Object.values(osmod.networkInterfaces())) {
    for (const iface of ifaces || []) {
      if (iface.family === "IPv4" && !iface.internal) return iface.address;
    }
  }
  return null;
}
