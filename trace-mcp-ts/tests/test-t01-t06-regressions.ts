/** Deterministic regression tests for fix.md T01..T06 and Section 9.1 (Worker lifecycle). */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as zlib from "zlib";
import * as crypto from "crypto";
import { SessionManager } from "../src/session";
import "../src/tools/index";
import { TOOLS } from "../src/tools/common";

function sha256(s: string | Buffer): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}

function setupT01ToT06Fixture(tmpDir: string) {
  const mgr = new SessionManager(tmpDir, "/nonexistent/chrome");
  const s = mgr.newSession();
  const root = s.trace_root;
  for (const d of ["jscall", "http_packet", "event", "cookie", "storage", "wasm"]) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
  }

  // PID 5678 hosts BOTH iframe (ctx 888001, tid 100) AND DedicatedWorker (ctx 977069, tid 200)
  // PID 5600 hosts top Window (ctx 777001, tid 50)
  const sharedSrc = "globalThis.fixtureShared = (globalThis.fixtureShared || 0) + 1; function sharedFn() { return 1; }";
  const sharedSha = sha256(sharedSrc);
  const workerSrc = "importScripts('/shared.js'); self.onmessage = () => fetch('/probe?from=worker');";
  const workerSha = sha256(workerSrc);
  const blobSrc = "onmessage=e=>postMessage(e.data)";
  const blobSha = sha256(blobSrc);
  const inlineSrc = "window.__inline_ok = true;";
  const inlineSha = sha256(inlineSrc);
  const unknownSrc = "/* internal v8 helper */ void 0;";
  const unknownSha = sha256(unknownSrc);

  const runLines = [
    JSON.stringify({ type: "trace_init", pid: 5600, ts: 1000 }),
    JSON.stringify({
      seq: 0, ts: 1000, pid: 5600, tid: 50, origin_call_id: 0, type: "context_init",
      context_id: 777001, frame_token: "TOP_FRAME", parent_frame_token: "",
      global_class: "Window", url: "http://127.0.0.1:18080/", origin: "http://127.0.0.1:18080", world: "main",
    }),
    JSON.stringify({
      seq: 0, ts: 1005, pid: 5678, tid: 100, origin_call_id: 0, type: "context_init",
      context_id: 888001, frame_token: "IFRAME_FRAME", parent_frame_token: "TOP_FRAME",
      global_class: "Window", url: "http://127.0.0.1:18081/frame", origin: "http://127.0.0.1:18081", world: "main",
    }),
    // 9.1: Blob + immediate terminate Worker (no context_init!)
    JSON.stringify({
      seq: 10, ts: 1010, pid: 5600, tid: 50, origin_call_id: 501, type: "construct",
      interface: "Blob", member: "Blob", args: [[blobSrc]], valueObj: { id: "blob0001", class: "Blob" }, context_id: 777001,
    }),
    JSON.stringify({
      seq: 11, ts: 1011, pid: 5600, tid: 50, origin_call_id: 501, type: "call",
      interface: "URL", member: "createObjectURL", args: ["[Object Blob]"],
      value: "blob:http://127.0.0.1:18080/probe-uuid", context_id: 777001,
    }),
    JSON.stringify({
      seq: 12, ts: 1012, pid: 5600, tid: 50, origin_call_id: 501, type: "construct",
      interface: "Worker", member: "Worker", args: ["blob:http://127.0.0.1:18080/probe-uuid"],
      valueObj: { id: "wrk_short", class: "Worker" }, context_id: 777001,
    }),
    JSON.stringify({
      seq: 13, ts: 1013, pid: 5600, tid: 50, origin_call_id: 501, type: "call",
      interface: "Worker", member: "terminate", thisObj: { id: "wrk_short", class: "Worker" },
      args: [], value: "undefined", context_id: 777001,
    }),
    // Real Worker created in iframe (pid 5678, ctx 888001) and initialized (ctx 977069, tid 200)
    JSON.stringify({
      seq: 100, ts: 1020, pid: 5678, tid: 100, origin_call_id: 601, type: "construct",
      interface: "Worker", member: "Worker", args: ["/worker.js"],
      valueObj: { id: "wrk_main", class: "Worker" }, context_id: 888001,
    }),
    JSON.stringify({
      seq: 101, ts: 1025, pid: 5678, tid: 200, origin_call_id: 0, type: "context_init",
      context_id: 977069, frame_token: "", parent_frame_token: "",
      global_class: "DedicatedWorkerGlobalScope", url: "http://127.0.0.1:18081/worker.js",
      origin: "http://127.0.0.1:18081", world: "main",
    }),
    // T06: Three throwing postMessage calls + one origin-mismatch call
    JSON.stringify({
      seq: 200, ts: 1030, pid: 5600, tid: 50, origin_call_id: 502, type: "call",
      interface: "Window", member: "postMessage", args: [],
      exception: "TypeError: Failed to execute 'postMessage' on 'Window': 1 argument required, but only 0 present.",
      context_id: 777001,
    }),
    JSON.stringify({
      seq: 201, ts: 1031, pid: 5600, tid: 50, origin_call_id: 502, type: "call",
      interface: "Window", member: "postMessage", args: ["[Function]", "http://127.0.0.1:18080"],
      exception: "DataCloneError: () => {} could not be cloned.",
      context_id: 777001,
    }),
    JSON.stringify({
      seq: 202, ts: 1032, pid: 5600, tid: 50, origin_call_id: 502, type: "call",
      interface: "Window", member: "postMessage", args: [{}, "not-an-origin"],
      exception: "SyntaxError: Failed to execute 'postMessage' on 'Window': Invalid target origin 'not-an-origin'",
      context_id: 777001,
    }),
    // Legal targetOrigin that mismatches receiver origin (18080 vs 18081) -> NOT a failed_attempt, NOT matched!
    JSON.stringify({
      seq: 203, ts: 1033, pid: 5600, tid: 50, origin_call_id: 502, type: "call",
      interface: "Window", member: "postMessage", args: [{ message_id: "origin-mismatch" }, "http://127.0.0.1:18081"],
      value: "undefined", context_id: 777001,
    }),
    // T02: Worker.postMessage (ts=2000) while Window heartbeat arrives 9ms later (ts=2009),
    // and real Worker delivery happens 62ms later (ts=2062)!
    JSON.stringify({
      seq: 6834, ts: 2000, pid: 5678, tid: 100, origin_call_id: 700, type: "call",
      interface: "Worker", member: "postMessage", thisObj: { id: "wrk_main", class: "Worker" },
      args: [{ kind: "job", message_id: "work-1" }], value: "undefined", context_id: 888001,
    }),
    JSON.stringify({
      seq: 6840, ts: 2004, pid: 5600, tid: 50, origin_call_id: 701, type: "call",
      interface: "Window", member: "postMessage",
      args: [{ kind: "heartbeat", message_id: "heartbeat-0" }, "http://127.0.0.1:18081"],
      value: "undefined", context_id: 777001,
    }),
    // Worker sends reply back to iframe (ts=2100)
    JSON.stringify({
      seq: 6920, ts: 2100, pid: 5678, tid: 200, origin_call_id: 702, type: "call",
      interface: "DedicatedWorkerGlobalScope", member: "postMessage",
      args: [{ kind: "reply", message_id: "work-1" }], value: "undefined", context_id: 977069,
    }),
    // T01: WorkerGlobalScope.fetch in shared PID 5678 (context_id 977069, origin_call_id 10506546)
    JSON.stringify({
      seq: 6974, ts: 2080, pid: 5678, tid: 200, origin_call_id: 10506546, type: "call",
      interface: "WorkerGlobalScope", member: "fetch", args: ["/probe?from=worker"],
      value: "[Object Promise]", context_id: 977069,
      stack: [{ func: "onmessage", file: "http://127.0.0.1:18081/worker.js", line: 4, col: 9 }],
    }),
    // T05: Synthetic JSON value regression records (exact cases from fix.md §5)
    JSON.stringify({ seq: 7001, ts: 3001, pid: 5678, context_id: 888001, type: "get", interface: "MessageEvent", member: "get data", value: "{\"event\":\"init\"}" }),
    JSON.stringify({ seq: 7002, ts: 3002, pid: 5678, context_id: 888001, type: "get", interface: "MessageEvent", member: "get data", value: { event: "init" } }),
    JSON.stringify({ seq: 7003, ts: 3003, pid: 5678, context_id: 888001, type: "get", interface: "MessageEvent", member: "get data", value: "{\"event\":\"complete\"}" }),
    JSON.stringify({ seq: 7004, ts: 3004, pid: 5678, context_id: 888001, type: "get", interface: "MessageEvent", member: "get data", value: "{bad-json" }),
    JSON.stringify({ seq: 7005, ts: 3005, pid: 5678, context_id: 888001, type: "get", interface: "MessageEvent", member: "get data", value: "{\"event\":null}" }),
    JSON.stringify({ seq: 7006, ts: 3006, pid: 5678, context_id: 888001, type: "get", interface: "MessageEvent", member: "get data", value: "{\"other\":1}" }),
    JSON.stringify({ seq: 7007, ts: 3007, pid: 5678, context_id: 888001, type: "get", interface: "MessageEvent", member: "get data", value: "plain-string" }),
  ];
  fs.writeFileSync(path.join(root, "run.jsonl"), runLines.join("\n") + "\n", "utf8");

  // Events in PID 5678:
  // - Window listener add (teaches documentId=DOC_IFRAME -> iframe realm)
  // - Window heartbeat receive at ts=2009 (eventId=ev_hb0)
  // - DedicatedWorkerGlobalScope receive at ts=2062 (eventId=ev_wjob1) -> worker realm!
  // - TWO iframe Worker-object listener calls sharing eventId=ev_wreply1 at ts=2105 -> 1 delivery, iframe realm!
  const evLines = [
    JSON.stringify({ type: "trace_init", pid: 5678 }),
    JSON.stringify({
      seq: 10, ts: 1006, pid: 5678, type: "eventListenerAdds", kind: "listener_add", eventType: "message",
      listenerTarget: { interface: "Window", isWindow: true, documentId: "DOC_IFRAME" },
    }),
    JSON.stringify({
      seq: 6851, ts: 2009, pid: 5678, type: "eventListenerCalls", kind: "listener_call", eventType: "message",
      eventId: "ev_hb0", listenerId: "L_WIN", isTrusted: true,
      target: { interface: "Window", isWindow: true, documentId: "DOC_IFRAME" },
      payload: { type: "message", dataBytes: 42 },
    }),
    JSON.stringify({
      seq: 6914, ts: 2062, pid: 5678, type: "eventListenerCalls", kind: "listener_call", eventType: "message",
      eventId: "ev_wjob1", listenerId: "L_WRK_SCOPE", isTrusted: true,
      target: { interface: "DedicatedWorkerGlobalScope", isWindow: false, documentId: "DOC_WORKER" },
      payload: { type: "message", dataBytes: 331 },
    }),
    // T03 & T02: Worker object callback in iframe (2 listeners sharing same eventId "ev_wreply1")
    JSON.stringify({
      seq: 6929, ts: 2105, pid: 5678, type: "eventListenerCalls", kind: "listener_call", eventType: "message",
      eventId: "ev_wreply1", listenerId: "L_IFRAME_W1", isTrusted: true,
      target: { interface: "Worker", isWindow: false, documentId: "DOC_IFRAME" },
      listenerTarget: { interface: "Worker", isWindow: false, documentId: "DOC_IFRAME" },
      payload: { type: "message", dataBytes: 48 },
    }),
    JSON.stringify({
      seq: 6930, ts: 2105, pid: 5678, type: "eventListenerCalls", kind: "listener_call", eventType: "message",
      eventId: "ev_wreply1", listenerId: "L_IFRAME_W2", isTrusted: true,
      target: { interface: "Worker", isWindow: false, documentId: "DOC_IFRAME" },
      listenerTarget: { interface: "Worker", isWindow: false, documentId: "DOC_IFRAME" },
      payload: { type: "message", dataBytes: 48 },
    }),
  ];
  fs.writeFileSync(path.join(root, "event", "trace_event_process_5678.jsonl"), evLines.join("\n") + "\n", "utf8");

  // T01: HTTP packet for Worker fetch (originPid=5678, originCallId=10506546, originExecutionContextId=0!)
  // T04: Compressed HTTP packet for /shared.js + HTML with inline <script>
  const sharedGz = zlib.gzipSync(Buffer.from(sharedSrc, "utf8"));
  const sharedWireSha = sha256(sharedGz); // intentionally DIFFERENT from sharedSha (compressed vs uncompressed!)
  const htmlBody = `<!doctype html><script src="/shared.js"></script><script>${inlineSrc}</script>`;
  const htmlSha = sha256(htmlBody);

  fs.writeFileSync(path.join(root, "http_packet", "000001_shared.http_packet.json"), JSON.stringify({
    url: "http://127.0.0.1:18080/shared.js", method: "GET", status: 200,
    responseHeaders: [{ name: "Content-Encoding", value: "gzip" }],
    responseBody: {
      kind: "text", contentType: "text/javascript", bytes: sharedGz.length,
      sha256: sharedWireSha, isContentEncoded: true, compressionEncodings: ["gzip"],
      base64: sharedGz.toString("base64"),
    },
  }));
  fs.writeFileSync(path.join(root, "http_packet", "000002_page.http_packet.json"), JSON.stringify({
    url: "http://127.0.0.1:18080/", method: "GET", status: 200,
    responseBody: { kind: "text", contentType: "text/html", bytes: htmlBody.length, sha256: htmlSha, text: htmlBody },
  }));
  fs.writeFileSync(path.join(root, "http_packet", "000014_probe.http_packet.json"), JSON.stringify({
    url: "http://127.0.0.1:18081/probe?from=worker", method: "GET", status: 200,
    responseBody: { kind: "text", contentType: "text/plain", bytes: 2, sha256: sha256("ok"), text: "ok" },
  }));
  const httpIdx = [
    JSON.stringify({
      requestId: "pid5610-000001-1", seq: 1, originPid: 5600, originCallId: 0, originExecutionContextId: 0,
      file: "000001_shared.http_packet.json", url: "http://127.0.0.1:18080/shared.js",
      method: "GET", status: 200, contentType: "text/javascript", bytes: sharedGz.length, responseSha256: sharedWireSha, startMs: 1001,
    }),
    JSON.stringify({
      requestId: "pid5610-000002-2", seq: 2, originPid: 5600, originCallId: 0, originExecutionContextId: 0,
      file: "000002_page.http_packet.json", url: "http://127.0.0.1:18080/",
      method: "GET", status: 200, contentType: "text/html", bytes: htmlBody.length, responseSha256: htmlSha, startMs: 1000,
    }),
    JSON.stringify({
      requestId: "pid5610-000014-140", seq: 14, originPid: 5678, originCallId: 10506546, originExecutionContextId: 0,
      correlationStatus: 1, file: "000014_probe.http_packet.json",
      url: "http://127.0.0.1:18081/probe?from=worker", method: "GET", status: 200,
      contentType: "text/plain", bytes: 2, responseSha256: sha256("ok"), startMs: 2081,
    }),
  ];
  fs.writeFileSync(path.join(root, "http_packet", "index.jsonl"), httpIdx.join("\n") + "\n", "utf8");

  // jscall scripts + dicts across PID 5600 (Window) & PID 5678 (iframe + Worker)
  fs.writeFileSync(path.join(root, "jscall", `script_${sharedSha}_${sharedSrc.length}.js`), sharedSrc, "utf8");
  fs.writeFileSync(path.join(root, "jscall", `script_${workerSha}_${workerSrc.length}.js`), workerSrc, "utf8");
  fs.writeFileSync(path.join(root, "jscall", `script_${blobSha}_${blobSrc.length}.js`), blobSrc, "utf8");
  fs.writeFileSync(path.join(root, "jscall", `script_${inlineSha}_${inlineSrc.length}.js`), inlineSrc, "utf8");
  fs.writeFileSync(path.join(root, "jscall", `script_${unknownSha}_${unknownSrc.length}.js`), unknownSrc, "utf8");

  fs.writeFileSync(path.join(root, "jscall", "trace_jscall_process_5600.dict.jsonl"), [
    JSON.stringify({ func_id: 1, kind: "js", name: "sharedFn", url: "http://127.0.0.1:18080/shared.js", line: 1, column: 64 }),
  ].join("\n") + "\n", "utf8");
  fs.writeFileSync(path.join(root, "jscall", "trace_jscall_process_5678.dict.jsonl"), [
    JSON.stringify({ func_id: 1, kind: "js", name: "sharedFn", url: "http://127.0.0.1:18081/shared.js", line: 1, column: 64 }),
    JSON.stringify({ func_id: 2, kind: "js", name: "onmessage", url: "http://127.0.0.1:18081/worker.js", line: 1, column: 29 }),
  ].join("\n") + "\n", "utf8");

  return { mgr, sessionId: s.session_id, sharedSha, workerSha, blobSha, inlineSha, unknownSha };
}

describe("fix.md T01..T06 & 9.1 regressions", () => {
  test("T01: Worker HTTP fetch in shared PID reports execution realm=worker and creator=iframe", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-t01-"));
    try {
      const { mgr, sessionId } = setupT01ToT06Fixture(tmp);
      const flows = (await TOOLS.get("get_http_flows")!.handler({
        session_id: sessionId, mode: "full", filters: { url_contains: "/probe?from=worker" },
      }, mgr)).structuredContent;
      assert.equal(flows.flows.length, 1);
      const f = flows.flows[0];
      assert.equal(f.realm_kind, "worker", "Worker fetch execution realm MUST be worker, not iframe");
      assert.equal(f.execution_context_id, 977069);
      assert.equal(f.creator_realm_kind, "iframe");
      assert.equal(f.realm_resolution, "exact_origin_call");

      // Also check get_request_detail agrees with get_http_flows
      const det = (await TOOLS.get("get_request_detail")!.handler({
        session_id: sessionId, request_key: "pid5610-000014-140",
      }, mgr)).structuredContent;
      assert.equal(det.realm_kind, "worker");
      assert.equal(det.creator_realm_kind, "iframe");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("T02, T03, T06: channel-strict pairing, eventId delivery dedupe, Worker object listener_realm=iframe, failed sends excluded", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-t02-"));
    try {
      const { mgr, sessionId } = setupT01ToT06Fixture(tmp);
      const msg = (await TOOLS.get("get_messages")!.handler({ session_id: sessionId }, mgr)).structuredContent;

      // T06: 3 throwing postMessage calls must NOT be counted in total_sends!
      // Actual valid sends: seq 203 (origin mismatch), seq 6834 (Worker job), seq 6840 (Window hb), seq 6920 (Worker reply) = 4
      assert.equal(msg.total_sends, 4);
      assert.equal(msg.total_failed_attempts, 3);
      assert.equal(msg.failed_attempts.length, 3);
      assert.ok(msg.failed_attempts.every((x: any) => x.outcome === "send_attempt_failed"));

      // T06: Legal origin-mismatch call (seq 203) is NOT a failed attempt and NOT matched to 18081 or 18080 wrongly
      const mismatchSend = msg.messages.find((m: any) => m.seq === 203);
      assert.ok(mismatchSend);
      assert.equal(mismatchSend.direction, "send");
      assert.equal(mismatchSend.match_status, "unmatched");

      // T02: Worker job send (seq 6834, ts=2000) MUST pair with DedicatedWorkerGlobalScope delivery (seq 6914, ts=2062),
      // NOT with Window heartbeat (seq 6851, ts=2009)!
      const workerJob = msg.messages.find((m: any) => m.seq === 6834);
      assert.equal(workerJob.match_status, "matched");
      assert.equal(workerJob.matched_receive_seq, 6914);
      assert.equal(workerJob.to_context.target_interface, "DedicatedWorkerGlobalScope");
      assert.equal(workerJob.to_context.realm_kind, "worker");

      // T02: Window heartbeat (seq 6840, ts=2004) pairs with Window delivery (seq 6851, ts=2009)
      const winHb = msg.messages.find((m: any) => m.seq === 6840);
      assert.equal(winHb.matched_receive_seq, 6851);
      assert.equal(winHb.to_context.target_interface, "Window");

      // T02 + T03: Two iframe Worker-object listeners (seq 6929 & 6930 sharing eventId="ev_wreply1")
      // MUST dedupe into ONE delivery (total_deliveries=3, listener_count=2) AND listener_realm MUST be iframe!
      assert.equal(msg.total_deliveries, 3);
      const replyDel = msg.messages.find((m: any) => m.delivery_id === "ev_wreply1");
      assert.ok(replyDel);
      assert.equal(replyDel.listener_count, 2);
      assert.equal(replyDel.target_interface, "Worker");
      assert.equal(replyDel.listener_realm.realm_kind, "iframe", "Worker object listener MUST execute in owning iframe realm, NOT worker!");

      // T06: get_api_footprint reports attempts/succeeded/failed on Window.postMessage (3 failed + 2 succeeded = 5)
      const fp = (await TOOLS.get("get_api_footprint")!.handler({ session_id: sessionId, pid: 5600 }, mgr)).structuredContent;
      const pmApi = fp.realms[0].apis.find((a: any) => a.member === "postMessage");
      assert.equal(pmApi.attempts, 5);
      assert.equal(pmApi.succeeded, 2);
      assert.equal(pmApi.failed, 3);
      assert.ok(pmApi.sample_exception.includes("TypeError"));

      // 9.1: get_summary reports worker_instances with terminated_before_init vs initialized
      const sum = (await TOOLS.get("get_summary")!.handler({ session_id: sessionId }, mgr)).structuredContent;
      assert.equal(sum.worker_instances.length, 2);
      const shortWrk = sum.worker_instances.find((w: any) => w.object_id === "wrk_short");
      assert.equal(shortWrk.status, "terminated_before_init");
      assert.equal(shortWrk.execution_realm_id, null);
      assert.ok(shortWrk.blob_source && shortWrk.blob_source.sha256);
      const mainWrk = sum.worker_instances.find((w: any) => w.object_id === "wrk_main");
      assert.equal(mainWrk.status, "initialized");
      assert.equal(mainWrk.execution_context_id, 977069);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("T04: list_scripts resolves compressed HTTP, inline <script>, Blob Worker, multi-PID shared.js, and explicit unknown", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-t04-"));
    try {
      const { mgr, sessionId, sharedSha, blobSha, inlineSha, unknownSha } = setupT01ToT06Fixture(tmp);
      const ls = (await TOOLS.get("list_scripts")!.handler({ session_id: sessionId, limit: 100 }, mgr)).structuredContent;

      // Compressed /shared.js matched across BOTH PID 5600 (Window) & PID 5678 (iframe/Worker)!
      const sharedItem = ls.scripts.find((x: any) => x.sha256 === sharedSha);
      assert.ok(sharedItem, "shared.js listed");
      assert.equal(sharedItem.provenance_status, "resolved");
      assert.ok(sharedItem.url.includes("/shared.js"));
      assert.ok(sharedItem.pids.includes(5600) && sharedItem.pids.includes(5678), "both PIDs associated");
      assert.ok(sharedItem.instances.length >= 2);

      // Inline <script> extracted & matched
      const inlineItem = ls.scripts.find((x: any) => x.sha256 === inlineSha);
      assert.ok(inlineItem);
      assert.equal(inlineItem.provenance_status, "resolved");
      assert.equal(inlineItem.instances[0].origin_kind, "inline");
      assert.equal(inlineItem.instances[0].parent_document_url, "http://127.0.0.1:18080/");

      // Blob Worker matched with creator_call_id
      const blobItem = ls.scripts.find((x: any) => x.sha256 === blobSha);
      assert.ok(blobItem);
      assert.equal(blobItem.provenance_status, "resolved");
      assert.equal(blobItem.instances[0].origin_kind, "blob");
      assert.equal(blobItem.instances[0].creator_call_id, 501);

      // Unresolved script explicitly reports provenance_status="unknown" + unknown_reason
      const unkItem = ls.scripts.find((x: any) => x.sha256 === unknownSha);
      assert.ok(unkItem);
      assert.equal(unkItem.provenance_status, "unknown");
      assert.ok(unkItem.unknown_reason);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("T05: raw, where, fields, and aggregate group_by share consistent JSON value normalization", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-t05-"));
    try {
      const { mgr, sessionId } = setupT01ToT06Fixture(tmp);

      // aggregate group_by:["value.event"] on 7 MessageEvent.get data records
      const agg = (await TOOLS.get("get_records")!.handler({
        session_id: sessionId, log: "domtrace", mode: "aggregate",
        filters: { interface: "MessageEvent", member: "get data" },
        group_by: ["value.event"],
      }, mgr)).structuredContent;

      assert.equal(agg.total_matched, 7);
      const byKey = new Map(agg.groups.map((g: any) => [String(g.key["value.event"]), g.count]));
      assert.equal(byKey.get("init"), 2, "string JSON + object JSON must both group as init:2");
      assert.equal(byKey.get("complete"), 1);
      assert.equal(byKey.get("null"), 1, "explicit JSON null stays null");
      assert.equal(byKey.get("<invalid_json>"), 1, "invalid JSON distinguished from null and missing");
      assert.equal(byKey.get("<missing>"), 2, "missing key + plain string grouped as <missing>, NOT null");

      // where:{"value.event":"init"} returns both string-JSON and object-JSON records!
      const filtered = (await TOOLS.get("get_records")!.handler({
        session_id: sessionId, log: "domtrace", mode: "raw",
        filters: { interface: "MessageEvent", member: "get data" },
        where: { "value.event": "init" },
      }, mgr)).structuredContent;
      assert.equal(filtered.records.length, 2);
      assert.equal(filtered.records[0].value_parsed.event, "init");

      // fields:["value.event"] projects the nested value cleanly
      const projected = (await TOOLS.get("get_records")!.handler({
        session_id: sessionId, log: "domtrace", mode: "compact",
        filters: { interface: "MessageEvent", member: "get data" },
        where: { "value.event": "complete" },
        fields: ["seq", "value.event"],
      }, mgr)).structuredContent;
      assert.equal(projected.records.length, 1);
      assert.equal(projected.records[0].value.event, "complete");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
