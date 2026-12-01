/** Unit tests covering fix_plan.md P0-1..P2-5 MCP optimizations. */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as zlib from "zlib";
import { SessionManager } from "../src/session";
import "../src/tools/index";
import { TOOLS, enforceTextBudget } from "../src/tools/common";

function makeFixtureSession(baseDir: string): { mgr: SessionManager; sessionId: string; traceRoot: string } {
  const mgr = new SessionManager(baseDir, "/nonexistent/chrome");
  const s = mgr.newSession();
  const root = s.trace_root;
  fs.mkdirSync(path.join(root, "jscall"), { recursive: true });
  fs.mkdirSync(path.join(root, "http_packet"), { recursive: true });
  fs.mkdirSync(path.join(root, "cookie"), { recursive: true });
  fs.mkdirSync(path.join(root, "storage"), { recursive: true });
  fs.mkdirSync(path.join(root, "event"), { recursive: true });
  fs.mkdirSync(path.join(root, "wasm"), { recursive: true });

  // 1. run.jsonl (context_init + dom APIs + setTimeout + postMessage)
  const runLines = [
    JSON.stringify({ type: "trace_init", pid: 1001, ts: 1000 }),
    JSON.stringify({
      seq: 0, ts: 1000, pid: 1001, origin_call_id: 0, type: "context_init",
      tid: 1, context_id: 5001, frame_token: "FTOP", parent_frame_token: "",
      global_class: "Window", url: "https://example.test/", origin: "https://example.test", world: "main",
    }),
    JSON.stringify({
      seq: 1, ts: 1005, pid: 1001, origin_call_id: 0, type: "context_init",
      tid: 1, context_id: 5002, frame_token: "FCHILD", parent_frame_token: "FTOP",
      global_class: "Window", url: "https://iframe.test/widget", origin: "https://iframe.test", world: "main",
    }),
    JSON.stringify({
      seq: 2, ts: 1010, pid: 1001, origin_call_id: 10, type: "get",
      interface: "Navigator", member: "userAgent", value: "Chrome/149", tid: 1, context_id: 5001,
      stack: [{ func: "init", file: "https://example.test/app.js", line: 1, col: 50 }],
    }),
    JSON.stringify({
      seq: 3, ts: 1011, pid: 1001, origin_call_id: 10, type: "get",
      interface: "Navigator", member: "userAgent", value: "Chrome/149", tid: 1, context_id: 5001,
      stack: [{ func: "init", file: "https://example.test/app.js", line: 1, col: 60 }],
    }),
    JSON.stringify({
      seq: 4, ts: 1012, pid: 1001, origin_call_id: 10, type: "call",
      interface: "Window", member: "setTimeout", args: ["[Function]", 50], value: 1, tid: 1, context_id: 5001,
      stack: [{ func: "schedulePost", file: "https://example.test/app.js", line: 1, col: 100 }],
    }),
    JSON.stringify({
      seq: 5, ts: 1020, pid: 1001, origin_call_id: 10, type: "call",
      interface: "Window", member: "postMessage", args: [{ hello: "world" }, "https://iframe.test"],
      value: "undefined", tid: 1, context_id: 5001,
    }),
    JSON.stringify({
      seq: 6, ts: 1025, pid: 1001, origin_call_id: 20, type: "get",
      interface: "Screen", member: "width", value: 1440, tid: 1, context_id: 5002,
    }),
  ];
  fs.writeFileSync(path.join(root, "run.jsonl"), runLines.join("\n") + "\n", "utf8");

  // 2. jscall jsonl + dict + minified single-line script + padded eval
  const jscallLines = [
    JSON.stringify({ type: "trace_init", log: "jscall", pid: 1001 }),
    JSON.stringify({ seq: 10, ts: 1010, pid: 1001, tid: 1, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 200, exception: false }),
    JSON.stringify({ seq: 20, ts: 1062, pid: 1001, tid: 1, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 2, duration_us: 350, exception: false }),
    JSON.stringify({
      seq: 30, ts: 1030, pid: 1001, tid: 1, origin_call_id: 10, type: "eval_call", context_id: 5001,
      sha256: "eeee111122223333", raw_length: 5040, trimmed_code: "return 42;",
      return_value: 42, exception: false,
    }),
    JSON.stringify({
      seq: 31, ts: 1040, pid: 1001, tid: 1, origin_call_id: 10, type: "exception_throw", context_id: 5001,
      caught: true, error_name: "TypeError", message: "probe failed",
      stack: [{ func: "probe", file: "https://example.test/app.js", line: 1, col: 120 }],
    }),
    JSON.stringify({
      seq: 32, ts: 1045, pid: 1001, tid: 1, origin_call_id: 10, type: "exception_throw", context_id: 5001,
      caught: true, error_name: "TypeError", message: "probe failed",
      stack: [{ func: "probe", file: "https://example.test/app.js", line: 1, col: 120 }],
    }),
  ];
  fs.writeFileSync(path.join(root, "jscall", "trace_jscall_process_1001.jsonl"), jscallLines.join("\n") + "\n", "utf8");
  const dictLines = [
    JSON.stringify({ func_id: 1, kind: "js", name: "init", url: "https://example.test/app.js", line: 1, column: 0 }),
    JSON.stringify({ func_id: 2, kind: "js", name: "onTimer", url: "https://example.test/app.js", line: 1, column: 200 }),
  ];
  fs.writeFileSync(path.join(root, "jscall", "trace_jscall_process_1001.dict.jsonl"), dictLines.join("\n") + "\n", "utf8");
  const bigSingleLine = "var a=1;" + "x".repeat(200) + "function TARGET_MARKER(){return 99;}" + "y".repeat(200);
  fs.writeFileSync(path.join(root, "jscall", "script_aaaa111122223333_" + bigSingleLine.length + ".js"), bigSingleLine, "utf8");
  const paddedEval = " ".repeat(5000) + "return 42;";
  fs.writeFileSync(path.join(root, "jscall", "eval_eeee111122223333_" + paddedEval.length + ".js"), paddedEval, "utf8");

  // 3. event log (message receive at ts=1024 -> pairs with postMessage at ts=1020)
  const evLines = [
    JSON.stringify({ type: "trace_init", pid: 1001 }),
    JSON.stringify({
      seq: 1, ts: 1024, pid: 1001, origin_call_id: 0, type: "eventListenerCalls",
      kind: "listener_call", eventType: "message", isTrusted: true,
      target: { interface: "Window" }, payload: { type: "message", dataBytes: 18 },
    }),
  ];
  fs.writeFileSync(path.join(root, "event", "trace_event_process_1001.jsonl"), evLines.join("\n") + "\n", "utf8");

  // 4. cookie & storage logs
  const cookieLines = [
    JSON.stringify({ type: "trace_init", log: "cookie", pid: 1000 }),
    JSON.stringify({
      seq: 1, ts: 1015, pid: 1000, origin_call_id: 0, type: "cookieWrites",
      member: "SetCookieFromHttp", fromHttp: true, name: "sid", value: "tok123",
      url: "https://example.test/", attributes: { host: "example.test", path: "/", httpOnly: true, secure: true, sameSite: "Lax" },
    }),
  ];
  fs.writeFileSync(path.join(root, "cookie", "trace_cookie_process_1000.jsonl"), cookieLines.join("\n") + "\n", "utf8");
  const storageLines = [
    JSON.stringify({ type: "trace_init", pid: 1001 }),
    JSON.stringify({
      seq: 1, ts: 1018, pid: 1001, origin_call_id: 10, type: "storageOps",
      storageType: "localStorage", op: "setItem", key: "k1", oldValue: "", newValue: "v1",
      origin: "https://example.test", url: "https://example.test/", changed: true,
    }),
  ];
  fs.writeFileSync(path.join(root, "storage", "trace_storage_process_1001.jsonl"), storageLines.join("\n") + "\n", "utf8");

  // 5. http_packet index + gzipped response packet
  const respText = JSON.stringify({ ok: true, payload: "hello-tracechrome" });
  const gz = zlib.gzipSync(Buffer.from(respText, "utf8"));
  const pktName = "000001_POST_200_example.test_api.http_packet.json";
  fs.writeFileSync(path.join(root, "http_packet", pktName), JSON.stringify({
    url: "https://example.test/api/submit?ray=abc123",
    method: "POST",
    status: 200,
    requestHeaders: [{ name: "Cookie", value: "sid=tok123" }],
    responseHeaders: [
      { name: "Content-Encoding", value: "gzip" },
      { name: "Set-Cookie", value: "cf_clear=xyz999; Path=/; HttpOnly" },
    ],
    params: { postText: "{\"x\":1}", postBytes: 7 },
    meta: { startMs: 1014, endMs: 1019, durationMs: 5, statusText: "OK", httpVersion: "h2" },
    responseBody: {
      kind: "text",
      contentType: "application/json",
      bytes: gz.length,
      sha256: "1234567890abcdef",
      isContentEncoded: true,
      compressionEncodings: ["gzip"],
      base64: gz.toString("base64"),
      decompressedText: respText,
    },
  }), "utf8");
  const idxLines = [
    JSON.stringify({
      requestId: "pid1000-000001-1",
      seq: 1,
      pid: 1000,
      originPid: 1001,
      originCallId: 20,
      correlationStatus: 1,
      file: pktName,
      url: "https://example.test/api/submit?ray=abc123",
      method: "POST",
      status: 200,
      contentType: "application/json",
      bytes: gz.length,
      responseSha256: "1234567890abcdef",
      startMs: 1014,
      endMs: 1019,
      durationMs: 5,
      fromCache: false,
      fromServiceWorker: false,
    }),
  ];
  fs.writeFileSync(path.join(root, "http_packet", "index.jsonl"), idxLines.join("\n") + "\n", "utf8");

  return { mgr, sessionId: s.session_id, traceRoot: root };
}

describe("fix_plan.md P0/P1/P2 optimizations", () => {
  test("P0-1, P0-4, P1-2: get_summary http_packet + realms, get_records aggregate, get_api_footprint", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-fix-"));
    try {
      const { mgr, sessionId } = makeFixtureSession(tmp);

      // P0-4: get_summary includes http_packet & realms
      const sum = (await TOOLS.get("get_summary")!.handler({ session_id: sessionId }, mgr)).structuredContent;
      assert.ok(sum.logs.http_packet, "http_packet present in get_summary");
      assert.equal(sum.logs.http_packet.packets, 1);
      assert.equal(sum.logs.http_packet.status_histogram["200"], 1);
      assert.equal(sum.logs.http_packet.by_host["example.test"], 1);
      assert.equal(sum.realms.length, 2);

      // P0-1 & P1-2: get_records mode=aggregate
      const agg = (await TOOLS.get("get_records")!.handler({
        session_id: sessionId, log: "domtrace", mode: "aggregate",
        group_by: ["interface", "member", "type"],
      }, mgr)).structuredContent;
      assert.equal(agg.mode, "aggregate");
      const uaGroup = agg.groups.find((g: any) => g.key.member === "userAgent");
      assert.ok(uaGroup);
      assert.equal(uaGroup.count, 2);
      assert.equal(uaGroup.realm_kind, "window");
      assert.equal(uaGroup.execution_context_url, "https://example.test/");

      // P0-1: get_api_footprint grouped by realm
      const fp = (await TOOLS.get("get_api_footprint")!.handler({ session_id: sessionId }, mgr)).structuredContent;
      assert.equal(fp.realm_count, 2);
      const iframeRealm = fp.realms.find((r: any) => r.realm_kind === "iframe");
      assert.ok(iframeRealm);
      assert.equal(iframeRealm.execution_context_url, "https://iframe.test/widget");
      assert.equal(iframeRealm.apis[0].member, "width");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("P0-2: list_scripts + get_script_source byte_range & around_col", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-fix-"));
    try {
      const { mgr, sessionId } = makeFixtureSession(tmp);

      const listed = (await TOOLS.get("list_scripts")!.handler({ session_id: sessionId }, mgr)).structuredContent;
      assert.ok(listed.scripts.some((x: any) => x.kind === "eval" && x.padding_bytes === 5000 && x.call_id === 10));
      assert.ok(listed.scripts.some((x: any) => x.kind === "script" && x.max_line_len > 400));

      // byte_range slice on single-line minified script
      const sliced = (await TOOLS.get("get_script_source")!.handler({
        session_id: sessionId, sha256: "aaaa1111", byte_range: [208, 250],
      }, mgr)).structuredContent;
      assert.ok(sliced.text.includes("TARGET_MARKER"));

      // around_col snippet
      const around = (await TOOLS.get("get_script_source")!.handler({
        session_id: sessionId, sha256: "aaaa1111", around_col: { line: 1, col: 220, radius: 30 },
      }, mgr)).structuredContent;
      assert.ok(around.snippet.includes("TARGET_MARKER"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("P0-3 & P2-5: get_http_flows compact+fields+where, get_request_detail body modes, overflow save", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-fix-"));
    try {
      const { mgr, sessionId, traceRoot } = makeFixtureSession(tmp);

      const flows = (await TOOLS.get("get_http_flows")!.handler({
        session_id: sessionId, fields: ["request_key", "method", "status"],
        where: { status: 200 },
      }, mgr)).structuredContent;
      assert.equal(flows.flows.length, 1);
      assert.deepEqual(Object.keys(flows.flows[0]).sort(), ["method", "request_key", "status"]);

      // body: "text" returns single text (no duplicate base64 / decompressed_text)
      const detText = (await TOOLS.get("get_request_detail")!.handler({
        session_id: sessionId, request_key: "pid1000-000001-1", body: "text",
      }, mgr)).structuredContent;
      assert.equal(detText.response_body.mode, "text");
      assert.ok(detText.response_body.text.includes("hello-tracechrome"));
      assert.equal(detText.response_body.base64, undefined);
      assert.equal(detText.response_body.decompressed_text, undefined);

      // body: "save" writes file and does not inline text
      const detSave = (await TOOLS.get("get_request_detail")!.handler({
        session_id: sessionId, request_key: "pid1000-000001-1", body: "save",
      }, mgr)).structuredContent;
      assert.equal(detSave.response_body.mode, "save");
      assert.ok(fs.existsSync(detSave.response_body.saved_path));
      assert.equal(detSave.response_body.text, undefined);

      // P2-5: overflow budget persists + gives jq & trace_query hints
      const ov = enforceTextBudget(
        { big_field: "A".repeat(5000), small: 1 },
        { traceRoot, toolName: "test_tool", maxBytes: 2048 },
      );
      assert.equal(ov.truncated, true);
      const sc = ov.structuredContent as any;
      assert.ok(sc.saved_path && fs.existsSync(sc.saved_path));
      assert.equal(sc.largest_fields[0].field, "big_field");
      assert.ok(sc.inspect_commands.jq_keys.includes("jq"));
      assert.ok(sc.inspect_commands.trace_query_search.includes("trace_query.py"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("P1-1, P1-3, P1-4, P1-5: scheduled_by, roots, wait_for URLLoader flows, get_exceptions", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-fix-"));
    try {
      const { mgr, sessionId } = makeFixtureSession(tmp);

      // P1-1: call_id=20 at ts=1062 matches setTimeout(50ms) scheduled at ts=1012 by call_id=10
      const det = (await TOOLS.get("get_call_detail")!.handler({
        session_id: sessionId, pid: 1001, call_id: 20,
      }, mgr)).structuredContent;
      assert.equal(det.scheduled_by.kind, "timeout");
      assert.equal(det.scheduled_by.call_id, 10);
      assert.equal(det.scheduled_by.delay_ms, 50);

      // P1-1 & P1-3: get_root_causes & get_call_tree(roots_only=true, focus=...)
      const rc = (await TOOLS.get("get_root_causes")!.handler({ session_id: sessionId, pid: 1001 }, mgr)).structuredContent;
      assert.equal(rc.total_roots, 2);
      assert.equal(rc.roots[1].scheduled_by.kind, "timeout");

      const ctFocus = (await TOOLS.get("get_call_tree")!.handler({
        session_id: sessionId, pid: 1001, focus: "onTimer", format: "json",
      }, mgr)).structuredContent;
      assert.equal(ctFocus.forests["1001"].stats.total_roots, 2);
      assert.equal(ctFocus.forests["1001"].stats.filtered_roots, 1);

      // P1-4: wait_for reads URLLoader http_packet total_flow_count directly
      const wf = (await TOOLS.get("wait_for")!.handler({
        session_id: sessionId, condition: { total_flow_count: 1 }, timeout_ms: 1000,
      }, mgr)).structuredContent;
      assert.equal(wf.met, true);
      assert.equal(wf.snapshot.total_flow_count, 1);
      assert.equal(wf.snapshot.flow_source, "urlloader");
      assert.ok(wf.satisfied_conditions.some((c: string) => c.startsWith("total_flow_count:")));

      // P1-5: get_exceptions dedupes identical signature
      const ex = (await TOOLS.get("get_exceptions")!.handler({ session_id: sessionId, dedupe: true }, mgr)).structuredContent;
      assert.equal(ex.total_matched, 2);
      assert.equal(ex.unique_signatures, 1);
      assert.equal(ex.exceptions[0].count, 2);
      assert.equal(ex.exceptions[0].name, "TypeError");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("P2-1, P2-2, P2-3, P2-4: diff_sessions, get_messages, snapshot_scripts, cookie/storage timeline", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-fix-"));
    try {
      const { mgr, sessionId: sA } = makeFixtureSession(tmp);
      // Create second session with modified sha on same normalized URL
      const s2 = mgr.newSession();
      fs.mkdirSync(path.join(s2.trace_root, "http_packet"), { recursive: true });
      fs.writeFileSync(path.join(s2.trace_root, "http_packet", "index.jsonl"), JSON.stringify({
        requestId: "pid2-1", url: "https://example.test/api/submit?ray=def999",
        method: "POST", status: 200, bytes: 99, responseSha256: "fedcba0987654321",
      }) + "\n", "utf8");

      // P2-1: diff_sessions
      const diff = (await TOOLS.get("diff_sessions")!.handler({
        session_a: sA, session_b: s2.session_id,
      }, mgr)).structuredContent;
      assert.equal(diff.summary.changed, 1);
      assert.equal(diff.changed[0].sha_a, "1234567890abcdef");
      assert.equal(diff.changed[0].sha_b, "fedcba0987654321");

      // P2-2: get_messages pairs send (ts=1020) with receive (ts=1024)
      const msgs = (await TOOLS.get("get_messages")!.handler({ session_id: sA }, mgr)).structuredContent;
      assert.equal(msgs.total_sends, 1);
      assert.equal(msgs.total_receives, 1);
      const sendMsg = msgs.messages.find((m: any) => m.direction === "send");
      assert.equal(sendMsg.delivery_latency_ms, 4);
      assert.equal(sendMsg.target_origin, "https://iframe.test");

      // P2-3: snapshot_scripts exports & strips eval padding
      const snap = (await TOOLS.get("snapshot_scripts")!.handler({ session_id: sA }, mgr)).structuredContent;
      assert.ok(snap.count >= 2);
      assert.ok(fs.existsSync(snap.manifest_path));
      const evalSnap = snap.items.find((i: any) => i.kind === "eval");
      assert.ok(evalSnap && evalSnap.padding_bytes === 5000 && evalSnap.size === 10);

      // P2-4: cookie & storage timeline
      const ctl = (await TOOLS.get("get_records")!.handler({
        session_id: sA, log: "cookie", mode: "timeline",
      }, mgr)).structuredContent;
      assert.ok(ctl.events.some((e: any) => e.op === "http_send" && e.request_key === "pid1000-000001-1"));
      assert.ok(ctl.events.some((e: any) => e.op === "http_set_cookie_header" && e.name === "cf_clear"));

      const stl = (await TOOLS.get("get_records")!.handler({
        session_id: sA, log: "storage", mode: "timeline",
      }, mgr)).structuredContent;
      assert.equal(stl.events.length, 1);
      assert.equal(stl.events[0].key, "k1");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
