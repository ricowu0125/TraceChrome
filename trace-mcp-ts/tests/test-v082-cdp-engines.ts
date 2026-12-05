/** Unit tests for v0.8.2 CDP multi-target auto-attach, declarative Fetch engine,
 *  and server-side Debugger logpoints + pause watchdog. */
import test from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vm from "vm";
import { WebSocketServer } from "ws";
import { CdpClient } from "../src/cdp";
import {
  CdpFetchEngine,
  matchUrlPattern,
  normalizeFulfillHeaders,
  toCdpUrlPattern,
} from "../src/cdp-fetch";
import {
  CdpDebuggerEngine,
  buildSafeEvalExpression,
} from "../src/cdp-debugger";

test("v0.8.2: Fetch pattern matching & header normalization", () => {
  assert.equal(matchUrlPattern("*api/sign*", "https://example.com/v1/api/sign?x=1"), true);
  assert.equal(matchUrlPattern("*api/sign*", "https://example.com/v1/other"), false);
  assert.equal(matchUrlPattern("/api/v2", "https://host/api/v2/test"), true);
  assert.equal(matchUrlPattern("regex:v\\d+/sign$", "https://host/v2/sign"), true);
  assert.equal(matchUrlPattern("regex:v\\d+/sign$", "https://host/v2/other"), false);
  assert.equal(toCdpUrlPattern("/api/v2"), "*/api/v2*");
  assert.equal(toCdpUrlPattern("*api/*"), "*api/*");
  assert.equal(toCdpUrlPattern("regex:foo"), "*");

  // Strip Content-Encoding (br/gzip), pseudo-headers (:status), Transfer-Encoding;
  // recompute exact Content-Length and infer Content-Type from .js file.
  const norm = normalizeFulfillHeaders(
    {
      ":status": "200",
      "Content-Encoding": "br",
      "Content-Length": "999999",
      "Transfer-Encoding": "chunked",
      "X-Custom": "ok",
    },
    42,
    { preserveEncoding: false, filePath: "/tmp/patched.js" },
  );
  const byLower = new Map(norm.map((h) => [h.name.toLowerCase(), h.value]));
  assert.equal(byLower.has(":status"), false);
  assert.equal(byLower.has("content-encoding"), false);
  assert.equal(byLower.has("transfer-encoding"), false);
  assert.equal(byLower.get("content-length"), "42");
  assert.equal(byLower.get("x-custom"), "ok");
  assert.equal(byLower.get("content-type"), "application/javascript; charset=utf-8");

  // preserveEncoding=true keeps Content-Encoding verbatim
  const kept = normalizeFulfillHeaders(
    { "Content-Encoding": "gzip", "Content-Type": "application/json" },
    10,
    { preserveEncoding: true },
  );
  assert.equal(kept.find((h) => h.name.toLowerCase() === "content-encoding")?.value, "gzip");
});

test("v0.8.2: buildSafeEvalExpression handles circular refs, BigInt, TypedArray, depth & byte caps", () => {
  const ctx: Record<string, unknown> = {
    bi: 12345678901234567890n,
    u8: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    bigStr: "A".repeat(10000),
    deep: { a: { b: { c: { d: { e: 1 } } } } },
  };
  const cyc: Record<string, unknown> = { name: "root" };
  cyc["self"] = cyc;
  ctx["cyc"] = cyc;

  const rBi = vm.runInNewContext(buildSafeEvalExpression("bi", 3, 512), ctx);
  assert.equal(rBi, "12345678901234567890n");

  const rU8 = vm.runInNewContext(buildSafeEvalExpression("u8", 3, 512), ctx) as Record<string, unknown>;
  assert.equal(rU8["_type"], "Uint8Array");
  assert.equal(rU8["byteLength"], 4);
  assert.equal(rU8["hex"], "deadbeef");

  const rCyc = vm.runInNewContext(buildSafeEvalExpression("cyc", 3, 512), ctx) as Record<string, unknown>;
  assert.equal(rCyc["name"], "root");
  assert.equal(rCyc["self"], "[Circular]");

  const rBig = vm.runInNewContext(buildSafeEvalExpression("bigStr", 3, 256), ctx) as string;
  assert.equal(typeof rBig, "string");
  assert.ok(rBig.length <= 260 && rBig.includes("+9776 chars"), `unexpected rBig: ${String(rBig).slice(0, 80)}`);

  const rDeep = vm.runInNewContext(buildSafeEvalExpression("deep", 2, 512), ctx) as any;
  assert.equal(rDeep.a.b, "[Object]");

  const rErr = vm.runInNewContext(buildSafeEvalExpression("nonExistentVar.foo", 3, 512), ctx) as Record<string, unknown>;
  assert.ok(typeof rErr["_eval_error"] === "string");
});

test("v0.8.2: mock CDP multi-target auto-attach, Fetch file replay, Debugger logpoints & pause watchdog", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-cdp-v082-"));
  const mockJsPath = path.join(tmpDir, "mock.js");
  fs.writeFileSync(mockJsPath, "console.log('replayed');", "utf8");

  const received: Array<{ method: string; sessionId?: string; params?: any }> = [];
  let stallEvalOnce = false;
  let serverSocket: any = null;

  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  const addr = wss.address() as { port: number };

  wss.on("connection", (ws) => {
    serverSocket = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      const { id, method, params, sessionId } = msg;
      received.push({ method, sessionId, params });
      const reply = (result: Record<string, unknown>) =>
        ws.send(JSON.stringify({ id, result }));

      if (method === "Target.getTargets") {
        reply({
          targetInfos: [
            { targetId: "page-1", type: "page", url: "https://app.test/", title: "Main" },
          ],
        });
      } else if (method === "Target.attachToTarget") {
        reply({ sessionId: params.targetId === "page-1" ? "sess-page-1" : `sess-${params.targetId}` });
      } else if (method === "Debugger.setBreakpoint") {
        reply({
          breakpointId: "bp-script-1",
          actualLocation: { scriptId: params.location.scriptId, lineNumber: params.location.lineNumber, columnNumber: params.location.columnNumber },
        });
      } else if (method === "Debugger.evaluateOnCallFrame") {
        if (stallEvalOnce) {
          // Intentionally never reply to trigger pause watchdog!
          stallEvalOnce = false;
          return;
        }
        reply({ result: { type: "number", value: 42 } });
      } else if (method === "Runtime.evaluate") {
        reply({ result: { type: "string", value: `eval-on-${sessionId}` } });
      } else {
        reply({});
      }
    });
  });

  const cdp = new CdpClient(`ws://127.0.0.1:${addr.port}`);
  const fetchEng = new CdpFetchEngine(cdp);
  const dbgEng = new CdpDebuggerEngine(cdp, tmpDir);

  try {
    // 1. Auto-attach child worker with waitingForDebugger: true -> MUST auto-send Runtime.runIfWaitingForDebugger!
    await cdp.listTargets(true);
    // Register a failing attach hook to verify runIfWaitingForDebugger still runs in finally!
    cdp.onTargetAttach(() => { throw new Error("boom"); });

    serverSocket.send(JSON.stringify({
      method: "Target.attachedToTarget",
      sessionId: "sess-page-1",
      params: {
        sessionId: "sess-worker-1",
        waitingForDebugger: true,
        targetInfo: { targetId: "worker-1", type: "worker", url: "https://app.test/w.js", title: "" },
      },
    }));
    await new Promise((r) => setTimeout(r, 60));

    assert.ok(
      received.some((m) => m.method === "Runtime.runIfWaitingForDebugger" && m.sessionId === "sess-worker-1"),
      "must send Runtime.runIfWaitingForDebugger even when attach hook throws",
    );

    // Directed eval_js on worker-1 target
    const evRes = await cdp.evaluate("self.location.href", false, true, 3000, "worker-1");
    assert.equal((evRes["result"] as any).value, "eval-on-sess-worker-1");

    // 2. Declarative Fetch rule with local file_path + stale gzip header -> fulfilled with Content-Encoding stripped
    await fetchEng.setRules([{
      id: "r1",
      url_pattern: "*mock.js*",
      resource_type: "Script",
      action: "fulfill",
      status: 200,
      headers: { "Content-Encoding": "gzip", "Content-Length": "9999" },
      file_path: mockJsPath,
    }]);

    serverSocket.send(JSON.stringify({
      method: "Fetch.requestPaused",
      sessionId: "sess-page-1",
      params: {
        requestId: "req-1",
        resourceType: "Script",
        request: { url: "https://app.test/static/mock.js?v=1", method: "GET" },
      },
    }));
    // Unmatched request should immediately continueRequest
    serverSocket.send(JSON.stringify({
      method: "Fetch.requestPaused",
      sessionId: "sess-page-1",
      params: {
        requestId: "req-2",
        resourceType: "Image",
        request: { url: "https://app.test/logo.png", method: "GET" },
      },
    }));
    await new Promise((r) => setTimeout(r, 60));

    const fulfillCall = received.find((m) => m.method === "Fetch.fulfillRequest" && m.params?.requestId === "req-1");
    assert.ok(fulfillCall, "Fetch.fulfillRequest should be sent");
    const hdrMap = new Map((fulfillCall!.params.responseHeaders as Array<{ name: string; value: string }>)
      .map((h) => [h.name.toLowerCase(), h.value]));
    assert.equal(hdrMap.has("content-encoding"), false);
    assert.equal(hdrMap.get("content-length"), String(Buffer.byteLength("console.log('replayed');", "utf8")));
    assert.equal(Buffer.from(fulfillCall!.params.body, "base64").toString("utf8"), "console.log('replayed');");
    assert.ok(
      received.some((m) => m.method === "Fetch.continueRequest" && m.params?.requestId === "req-2"),
      "unmatched request must immediately continueRequest",
    );

    // 3. Server-side Debugger logpoint by script_id + line + column + max_hits=1 + auto-resume + disk JSONL
    await dbgEng.setLogpoints([{
      id: "lp1",
      script_id: "99",
      line: 1,
      column: 12345,
      expressions: ["secretKey"],
      max_hits: 1,
      pause_watchdog_ms: 250,
    }]);

    serverSocket.send(JSON.stringify({
      method: "Debugger.paused",
      sessionId: "sess-page-1",
      params: {
        reason: "other",
        hitBreakpoints: ["bp-script-1"],
        callFrames: [{
          callFrameId: "cf-1",
          functionName: "sign",
          url: "https://app.test/min.js",
          location: { scriptId: "99", lineNumber: 0, columnNumber: 12345 },
          scopeChain: [],
        }],
      },
    }));
    await new Promise((r) => setTimeout(r, 80));

    const read = dbgEng.readHits({ logpoint_id: "lp1" });
    assert.equal(read.total, 1);
    assert.equal(read.hits[0].values["secretKey"], 42);
    assert.equal(read.hits[0].location.column, 12345);
    assert.ok(fs.existsSync(read.log_file), "logpoints.jsonl persisted to disk");
    assert.ok(received.some((m) => m.method === "Debugger.resume"), "must auto-resume");
    assert.ok(received.some((m) => m.method === "Debugger.removeBreakpoint"), "must auto-retire at max_hits=1");

    // 4. Pause watchdog test: stalled evaluateOnCallFrame MUST still fire Debugger.resume!
    const resumesBefore = received.filter((m) => m.method === "Debugger.resume").length;
    await dbgEng.setLogpoints([{
      id: "lp_wd",
      script_id: "100",
      line: 1,
      column: 5,
      expressions: ["slow()"],
      max_hits: 5,
      pause_watchdog_ms: 200,
    }]);
    stallEvalOnce = true;
    serverSocket.send(JSON.stringify({
      method: "Debugger.paused",
      sessionId: "sess-page-1",
      params: {
        reason: "other",
        hitBreakpoints: ["bp-script-1"],
        callFrames: [{
          callFrameId: "cf-wd",
          functionName: "slowFn",
          url: "https://app.test/min.js",
          location: { scriptId: "100", lineNumber: 0, columnNumber: 5 },
          scopeChain: [],
        }],
      },
    }));
    await new Promise((r) => setTimeout(r, 320));
    const resumesAfter = received.filter((m) => m.method === "Debugger.resume").length;
    assert.ok(resumesAfter > resumesBefore, "watchdog must trigger Debugger.resume");
    assert.ok(dbgEng.getWatchdogResumeCount() >= 1, "watchdog resume counter incremented");

    // 5. Detached target cleans up gracefully
    serverSocket.send(JSON.stringify({
      method: "Target.detachedFromTarget",
      params: { sessionId: "sess-worker-1", targetId: "worker-1" },
    }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(cdp.getTarget("worker-1")?.alive, false);
  } finally {
    dbgEng.dispose();
    fetchEng.dispose();
    cdp.close();
    wss.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
