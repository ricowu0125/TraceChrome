/** Regression tests for fix.md (v0.7.0):
 * - F1: sparse filter pagination cursor advances past 200k scanBudget, multi-file boundary, no-match EOF, limit=1 lookahead
 * - F2: get_request_detail explicit request_body (text|base64|none|save), UTF-8 byte-safe truncation, mandatory truncation flags
 * - F3: get_summary entropy source_histogram & non-unknown type_histogram + v1 cache upgrade
 * - F4: get_canvas_sequences separates canvas_object_id (owner) vs context_object_id across 2D, OffscreenCanvas, WebGL, unlinked, WebAudio
 * - F6: browser_stop fixed-budget output with 1,200 files (action_completed, inventory_truncated, by_category, bounded files[])
 * - L1/L2: HTTP request_kind / correlation_confidence / correlation_missing_reason + offline get_object_detail
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import { SessionManager, STATE_RUNNING } from "../src/session";
import { getSummary, getRecords } from "../src/tools/trace";
import { getHttpFlows, getRequestDetail } from "../src/tools/net";
import { getCanvasSequences, getObjectDetail } from "../src/tools/analysis";
import { sliceUtf8Bytes } from "../src/decoders/httpacket";
import { TOOLS } from "../src/tools/common";
import "../src/tools/control";

function mkSession(tmpDir: string) {
  const mgr = new SessionManager(tmpDir, "/bin/true");
  const s = mgr.newSession();
  fs.mkdirSync(s.trace_root, { recursive: true });
  return { mgr, s, session_id: s.session_id, trace_root: s.trace_root };
}

function writeJsonl(p: string, rows: unknown[]) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

test("F1: sparse pagination cursor advances past 200,000-line scanBudget to hit line 200,002 and terminates cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix4-f1-"));
  try {
    const { mgr, session_id, trace_root } = mkSession(tmp);
    const jdir = path.join(trace_root, "jscall");
    fs.mkdirSync(jdir, { recursive: true });
    const jf = path.join(jdir, "trace_jscall_process_65176.jsonl");
    const fd = fs.openSync(jf, "w");
    let chunk = "";
    for (let seq = 1; seq <= 200001; seq++) {
      chunk += `{"seq":${seq},"pid":65176,"type":"fixture_filler"}\n`;
      if (seq % 10000 === 0) {
        fs.writeSync(fd, chunk);
        chunk = "";
      }
    }
    if (chunk) fs.writeSync(fd, chunk);
    fs.writeSync(fd, JSON.stringify({
      seq: 6574622, pid: 65176, type: "call_aggregate", func_id: 420, calls: 2400,
    }) + "\n");
    fs.writeSync(fd, JSON.stringify({
      seq: 6574623, pid: 65176, type: "call_aggregate", func_id: 421, calls: 100,
    }) + "\n");
    fs.closeSync(fd);

    // Page 1: scans first 200,000 lines, 0 matches, cursor MUST advance!
    const p1 = (getRecords({
      session_id,
      log: "jscall",
      filters: { pid: 65176, type: ["call_aggregate"] },
      limit: 1,
      fields: ["seq", "pid", "type"],
    }, mgr) as any).structuredContent;
    assert.equal(p1.records.length, 0);
    assert.equal(p1.scan_limited, true);
    assert.equal(p1.scanned_lines, 200000);
    assert.equal(p1.cursor_advanced, true);
    assert.ok(p1.next_cursor);

    // Page 2: resumes from byte offset of line 200,001, hits seq=6574622 and lookaheads 6574623
    const p2 = (getRecords({
      session_id,
      log: "jscall",
      filters: { pid: 65176, type: ["call_aggregate"] },
      limit: 1,
      fields: ["seq", "pid", "type"],
      cursor: p1.next_cursor,
    }, mgr) as any).structuredContent;
    assert.equal(p2.records.length, 1);
    assert.equal(p2.records[0].seq, 6574622);
    assert.ok(p2.next_cursor);
    assert.notEqual(p2.next_cursor, p1.next_cursor);

    // Page 3: delivers lookahead seq=6574623 and reaches EOF (next_cursor === null)
    const p3 = (getRecords({
      session_id,
      log: "jscall",
      filters: { pid: 65176, type: ["call_aggregate"] },
      limit: 1,
      fields: ["seq", "pid", "type"],
      cursor: p2.next_cursor,
    }, mgr) as any).structuredContent;
    assert.equal(p3.records.length, 1);
    assert.equal(p3.records[0].seq, 6574623);
    assert.equal(p3.next_cursor, null);

    // Complete no-match query advances to EOF and stops cleanly (no infinite loop)
    let cur: string | undefined = undefined;
    let pages = 0;
    while (pages < 5) {
      pages += 1;
      const r: any = (getRecords({
        session_id,
        log: "jscall",
        filters: { pid: 65176, type: ["does_not_exist"] },
        limit: 1,
        ...(cur ? { cursor: cur } : {}),
      }, mgr) as any).structuredContent;
      assert.equal(r.records.length, 0);
      if (!r.next_cursor) break;
      assert.notEqual(r.next_cursor, cur);
      cur = r.next_cursor;
    }
    assert.equal(pages, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("F2: get_request_detail reports explicit POST truncation, UTF-8 byte-safe slicing, and request_body='save'", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix4-f2-"));
  try {
    // UTF-8 boundary check: '你好世界' = 12 UTF-8 bytes (3 bytes each)
    const u = sliceUtf8Bytes("你好世界", 7);
    assert.equal(u.text, "你好");
    assert.equal(u.returnedBytes, 6);
    assert.equal(u.totalBytes, 12);
    assert.equal(u.truncated, true);

    const { mgr, session_id, trace_root } = mkSession(tmp);
    const hpDir = path.join(trace_root, "http_packet");
    fs.mkdirSync(hpDir, { recursive: true });
    const fullPost = "zGcBDqIV9dtpxZ0u" + "A".repeat(93260 - 16);
    const sha = crypto.createHash("sha256").update(fullPost, "utf8").digest("hex");
    writeJsonl(path.join(hpDir, "index.jsonl"), [{
      requestId: "pid65132-000020-1a3",
      method: "POST",
      url: "https://challenges.cloudflare.com/fo/test",
      status: 200,
      requestKind: "fetch_or_xhr",
      originPid: 65176,
      originCallId: 99,
      file: "req20.http_packet.json",
      startMs: 100,
      endMs: 120,
    }]);
    fs.writeFileSync(path.join(hpDir, "req20.http_packet.json"), JSON.stringify({
      requestId: "pid65132-000020-1a3",
      method: "POST",
      url: "https://challenges.cloudflare.com/fo/test",
      status: 200,
      params: { postText: fullPost, postBytes: 93260, postSha256: sha, postJson: null },
      responseBody: { text: "ok", bytes: 2 },
    }), "utf8");

    // Inline truncated request body MUST expose explicit truncation fields
    const r1 = (await getRequestDetail({
      session_id,
      request_key: "pid65132-000020-1a3",
      body: "none",
      body_max_bytes: 16,
      fields: ["request_key", "params"],
    }, mgr) as any).structuredContent;
    assert.equal(r1.params.post_text, "zGcBDqIV9dtpxZ0u");
    assert.equal(r1.params.post_text_truncated, true);
    assert.equal(r1.params.post_returned_bytes, 16);
    assert.equal(r1.params.post_total_bytes, 93260);
    assert.equal(r1.params.post_sha256, sha);

    // request_body='save' writes full 93,260 bytes cleanly with matching SHA-256
    const rSave = (await getRequestDetail({
      session_id,
      request_key: "pid65132-000020-1a3",
      body: "none",
      request_body: "save",
    }, mgr) as any).structuredContent;
    assert.equal(rSave.params.post_saved_bytes, 93260);
    assert.equal(rSave.params.post_text_truncated, false);
    const savedBuf = fs.readFileSync(rSave.params.post_saved_path);
    assert.equal(savedBuf.length, 93260);
    assert.equal(crypto.createHash("sha256").update(savedBuf).digest("hex"), sha);

    // request_body='base64' aligns to 4-char blocks
    const rB64 = (await getRequestDetail({
      session_id,
      request_key: "pid65132-000020-1a3",
      body: "none",
      request_body: "base64",
      request_body_max_bytes: 19,
    }, mgr) as any).structuredContent;
    assert.equal(rB64.params.post_body_base64.length, 16);
    assert.equal(rB64.params.post_base64_truncated, true);

    // request_body='none' omits inline post_text
    const rNone = (await getRequestDetail({
      session_id,
      request_key: "pid65132-000020-1a3",
      body: "none",
      request_body: "none",
    }, mgr) as any).structuredContent;
    assert.equal(rNone.params.post_text, undefined);
    assert.equal(rNone.params.post_total_bytes, 93260);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("F3: get_summary classifies entropy records by source_histogram and upgrades v1 cache", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix4-f3-"));
  try {
    const { mgr, session_id, trace_root } = mkSession(tmp);
    const ep = path.join(trace_root, "entropy", "trace_entropy_process_65153.jsonl");
    writeJsonl(ep, [
      { seq: 1, ts: 1000, pid: 65153, tid: 1, source: "crypto.randomUUID", value: "uuid-1" },
      { seq: 2, ts: 1001, pid: 65153, tid: 1, source: "Date.now", value: 1001 },
      { seq: 3, ts: 1002, pid: 65153, tid: 1, source: "Math.random", value: 0.5 },
      { seq: 4, ts: 1003, pid: 65153, tid: 1, source: "Math.random", value: 0.25 },
    ]);
    // Plant a stale v1 cache claiming unknown: 4 to verify cache_version=2 refreshes it
    const st = fs.statSync(ep);
    fs.writeFileSync(path.join(trace_root, "_mcp_summary_cache.json"), JSON.stringify({
      "entropy/trace_entropy_process_65153.jsonl": {
        size: st.size, mtimeMs: st.mtimeMs, lines: 4, invalid_lines: 0,
        type_histogram: { unknown: 4 }, pid_set: [65153], ts_range: [1000, 1003], last_seq: 4,
        degraded: false, degraded_reasons: [],
      },
    }));

    const res = (getSummary({ session_id, log: "entropy" }, mgr) as any).structuredContent;
    assert.equal(res.logs.entropy.type_histogram.unknown, undefined);
    assert.equal(res.logs.entropy.type_histogram.entropy, 4);
    assert.deepEqual(res.logs.entropy.source_histogram, {
      "Math.random": 2,
      "crypto.randomUUID": 1,
      "Date.now": 1,
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("F4: get_canvas_sequences separates canvas_object_id from context_object_id across 2D, OffscreenCanvas, WebGL, unlinked & WebAudio", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix4-f4-"));
  try {
    const { mgr, session_id, trace_root } = mkSession(tmp);
    writeJsonl(path.join(trace_root, "run.jsonl"), [
      { type: "context_init", pid: 65176, context_id: 807559, url: "https://cf.test/", frame_url: "https://cf.test/", realm_kind: "iframe", ts: 1000 },
      // 1) HTMLCanvasElement -> 2D context
      { seq: 10, ts: 1001, pid: 65176, context_id: 807559, type: "call", interface: "HTMLCanvasElement", member: "getContext", thisObj: { id: "000000000009cd42", class: "HTMLCanvasElement" }, valueObj: { id: "0000000000088840", class: "CanvasRenderingContext2D" }, args: ["2d"] },
      { seq: 11, ts: 1002, pid: 65176, context_id: 807559, type: "call", interface: "CanvasRenderingContext2D", member: "getImageData", thisObj: { id: "0000000000088840", class: "CanvasRenderingContext2D" }, args: [0, 0, 1, 1] },
      // 2) OffscreenCanvas -> WebGL2 context (must work even when filtering kind="webgl")
      { seq: 20, ts: 1003, pid: 65176, context_id: 807559, type: "call", interface: "OffscreenCanvas", member: "getContext", thisObj: { id: "00000000000off01", class: "OffscreenCanvas" }, valueObj: { id: "00000000000gl201", class: "WebGL2RenderingContext" }, args: ["webgl2"] },
      { seq: 21, ts: 1004, pid: 65176, context_id: 807559, type: "call", interface: "WebGL2RenderingContext", member: "readPixels", thisObj: { id: "00000000000gl201", class: "WebGL2RenderingContext" }, args: [0, 0, 1, 1] },
      // 3) Unlinked 2D context (no getContext / get canvas observed)
      { seq: 30, ts: 1005, pid: 65176, context_id: 807559, type: "call", interface: "CanvasRenderingContext2D", member: "getImageData", thisObj: { id: "00000000000orphan", class: "CanvasRenderingContext2D" }, args: [0, 0, 1, 1] },
      // 4) WebAudio (must NOT invent canvas_object_id)
      { seq: 40, ts: 1006, pid: 65176, context_id: 807559, type: "call", interface: "OfflineAudioContext", member: "createAnalyser", thisObj: { id: "00000000000aud01", class: "OfflineAudioContext" }, valueObj: { id: "00000000000ana01", class: "AnalyserNode" } },
      { seq: 41, ts: 1007, pid: 65176, context_id: 807559, type: "call", interface: "AnalyserNode", member: "getFloatFrequencyData", thisObj: { id: "00000000000ana01", class: "AnalyserNode" } },
    ]);

    const all = (getCanvasSequences({ session_id, pid: 65176 }, mgr) as any).structuredContent;
    assert.equal(all.sequences.length, 4);

    const s2d = all.sequences[0];
    assert.equal(s2d.context_object_id, "0000000000088840");
    assert.equal(s2d.canvas_object_id, "000000000009cd42");
    assert.equal(s2d.canvas_class, "HTMLCanvasElement");

    const sOrphan = all.sequences[2];
    assert.equal(sOrphan.context_object_id, "00000000000orphan");
    assert.equal(sOrphan.canvas_object_id, null);
    assert.equal(sOrphan.owner_resolution_reason, "no_getContext_or_canvas_getter_observed");

    const sAudio = all.sequences[3];
    assert.equal(sAudio.kind, "webaudio");
    assert.equal(sAudio.canvas_object_id, undefined);
    assert.equal(sAudio.owner_object_id, "00000000000aud01");

    // Filtering kind="webgl" STILL resolves OffscreenCanvas owner!
    const glOnly = (getCanvasSequences({ session_id, pid: 65176, kind: "webgl" }, mgr) as any).structuredContent;
    assert.equal(glOnly.sequences.length, 1);
    assert.equal(glOnly.sequences[0].context_object_id, "00000000000gl201");
    assert.equal(glOnly.sequences[0].canvas_object_id, "00000000000off01");
    assert.equal(glOnly.sequences[0].canvas_class, "OffscreenCanvas");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("F6: browser_stop returns fixed-budget compact summary even with 1,200 trace files", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix4-f6-"));
  try {
    const { mgr, s, session_id, trace_root } = mkSession(tmp);
    mgr.setState(s, STATE_RUNNING, { chrome_pid: null, chrome_pgid: null });
    fs.writeFileSync(path.join(trace_root, "run.jsonl"), '{"seq":1}\n');
    const hpDir = path.join(trace_root, "http_packet");
    fs.mkdirSync(hpDir, { recursive: true });
    for (let i = 0; i < 1200; i++) {
      fs.writeFileSync(path.join(hpDir, `pkt_${String(i).padStart(4, "0")}.http_packet.json`), "{}");
    }

    const stopHandler = TOOLS.get("browser_stop")!.handler;
    const res = await stopHandler({ session_id }, mgr);
    const sc = (res as any).structuredContent;
    const serializedBytes = Buffer.byteLength(JSON.stringify(sc), "utf8");
    assert.equal(sc.action_completed, true);
    assert.equal(sc.total_files, 1201);
    assert.equal(sc.inventory_truncated, true);
    assert.ok(sc.files.length <= 25);
    assert.equal(sc.by_category.http_packet.count, 1200);
    assert.ok(serializedBytes < 16384, `expected compact response <16KB, got ${serializedBytes}B`);

    // Repeat call on already-stopped session is idempotent
    const res2 = (await stopHandler({ session_id }, mgr) as any).structuredContent;
    assert.equal(res2.action_completed, true);
    assert.equal(res2.state, "stopped");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("L1 + L2: HTTP correlation confidence/reason & offline get_object_detail", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix4-l1l2-"));
  try {
    const { mgr, session_id, trace_root } = mkSession(tmp);
    const hpDir = path.join(trace_root, "http_packet");
    fs.mkdirSync(hpDir, { recursive: true });
    writeJsonl(path.join(hpDir, "index.jsonl"), [
      { requestId: "req-nav", method: "GET", url: "https://app.test/", status: 200, requestKind: "navigation", originPid: 0, originCallId: 0, file: "nav.json", startMs: 10, endMs: 20 },
      { requestId: "req-js", method: "POST", url: "https://app.test/api", status: 200, requestKind: "fetch_or_xhr", originPid: 70, originCallId: 500, file: "js.json", startMs: 30, endMs: 40 },
    ]);
    const flows = (await getHttpFlows({ session_id }, mgr) as any).structuredContent.flows;
    assert.equal(flows[0].request_kind, "navigation");
    assert.equal(flows[0].correlation_confidence, "none");
    assert.equal(flows[0].correlation_missing_reason, "navigation_request");
    assert.equal(flows[1].request_kind, "fetch_or_xhr");
    assert.equal(flows[1].correlation_confidence, "kernel_exact");

    // L2: get_object_detail works offline with lineage + reflect + instrumented_interfaces.json + honest not_collected
    writeJsonl(path.join(trace_root, "run.jsonl"), [
      { seq: 1, ts: 100, pid: 70, type: "call", interface: "HTMLCanvasElement", member: "getContext", thisObj: { id: "00000000000c0001", class: "HTMLCanvasElement" }, valueObj: { id: "00000000000c0002", class: "WebGL2RenderingContext" }, value_type: "WebGL2RenderingContext", args: ["webgl2"] },
      { seq: 2, ts: 101, pid: 70, type: "call", interface: "WebGL2RenderingContext", member: "getParameter", thisObj: { id: "00000000000c0002", class: "WebGL2RenderingContext" }, args: [7937], value: "Apple M3" },
    ]);
    writeJsonl(path.join(trace_root, "jscall", "trace_jscall_process_70.jsonl"), [
      { seq: 10, ts: 102, pid: 70, type: "reflect", op: "getPrototypeOf", interface: "WebGL2RenderingContext", member: "", target_id: "00000000000c0002", other_id: "0000000000000000", return_value: "WebGL2RenderingContext.prototype" },
    ]);
    fs.writeFileSync(path.join(trace_root, "instrumented_interfaces.json"), JSON.stringify({
      WebGL2RenderingContext: ["getParameter", "readPixels", "getExtension"],
    }));

    const obj = (getObjectDetail({ session_id, object_id: "00000000000c0002", pid: 70 }, mgr) as any).structuredContent;
    assert.equal(obj.class_name, "WebGL2RenderingContext");
    assert.equal(obj.owner.object_id, "00000000000c0001");
    assert.equal(obj.coverage.prototype_chain, "observed_via_reflect");
    assert.equal(obj.coverage.property_descriptors, "not_collected");
    assert.equal(obj.coverage.function_arity_length, "not_collected");
    assert.deepEqual(obj.declared_members, ["getParameter", "readPixels", "getExtension"]);
    assert.equal(obj.reflect_evidence.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
