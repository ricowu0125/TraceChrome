/** Regression tests for fix 3.md items (v0.6.0):
 * - §3.1 / §3.2: streaming get_summary + _mcp_summary_cache.json + degraded flag + >16MB .bin O(1) slots
 * - §3.2: streaming get_records + lazy _mcp_seq_index.json seeking on large files
 * - E1: script/eval filename hex format invariant
 * - E3/F1-F8/F38: interfaces, wildcard interface, exclude_interfaces, members, since_seq/until_seq,
 *                 worker_instance_id, exception_name, stack_func/stack_col, exclude_fields,
 *                 where.*.contains on objects, max_bytes_per_field=0 no truncation in compact mode
 * - F9-F13: get_messages (data_event, channel, direction, since_seq/until_seq, include_payload, max_preview_bytes)
 * - F14-F17/F36: get_decision_probe (default detail='summary', exclude, args_path/args_equals, after_window_size)
 * - F18-F21: get_call_detail (ancestors shorthand, include_exceptions), get_calls_by_func
 * - F23-F25: list_scripts (parent_document_url, context_id, trigger_func_id)
 * - F26/F28: get_http_flows (url_regex), get_request_detail (encrypted_body detection)
 * - F30-F31: get_blob (list mode, min_nonzero, verify_sha256)
 * - F32-F34: search_all (substring, regex, case_insensitive, export_path)
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import { SessionManager } from "../src/session";
import { resolveProfile } from "../src/profiles";
import { getSummary, getRecords, getCallDetail } from "../src/tools/trace";
import {
  getMessages, getDecisionProbe, getBlob, listScripts, getCallsByFunc, searchAll,
} from "../src/tools/analysis";
import { getHttpFlows, getRequestDetail } from "../src/tools/net";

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

function mkBin(p: string, slots: Array<[number, number, number, number]>): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const buf = Buffer.alloc(16 + slots.length * 16);
  buf.write("JSCT", 0, "ascii");
  buf.writeUInt16LE(1, 4);
  buf.writeUInt16LE(0x20, 6);
  buf.writeUInt32LE(0x20, 8);
  buf.writeUInt32LE(0, 12);
  slots.forEach(([cid, val, kf, st], i) => {
    const off = 16 + i * 16;
    buf.writeUInt32LE(cid, off);
    buf.writeUInt32LE(val, off + 4);
    buf.writeUInt32LE(kf, off + 8);
    buf.writeUInt32LE(st, off + 12);
  });
  fs.writeFileSync(p, buf);
}

test("profiles whitelist accepts v0.6.0 async/sampling/stack-depth vars", () => {
  const env = resolveProfile("full", {
    MOZ_DOM_JSCALL_ASYNC: "1",
    MOZ_DOM_JSCALL_SAMPLE_EVERY: "10",
    MOZ_DOM_JSCALL_QUEUE_MAX_BYTES: "67108864",
    MOZ_DOM_TRACE_STACK_DEPTH: "6",
  });
  assert.equal(env["MOZ_DOM_JSCALL_ASYNC"], "1");
  assert.equal(env["MOZ_DOM_JSCALL_SAMPLE_EVERY"], "10");
  assert.equal(env["MOZ_DOM_JSCALL_QUEUE_MAX_BYTES"], "67108864");
  assert.equal(env["MOZ_DOM_TRACE_STACK_DEPTH"], "6");
});

test("§3.2: streaming get_summary caches metadata, detects degraded, and handles >16MB .bin without OOM", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix3-sum-"));
  try {
    const { mgr, session_id, trace_root } = mkSession(tmp);
    writeJsonl(path.join(trace_root, "run.jsonl"), [
      { type: "trace_init", pid: 100, ts: 1000 },
      { seq: 1, ts: 1001, pid: 100, type: "get", interface: "Navigator", member: "get userAgent", value: "Chrome" },
      { seq: 2, ts: 1005, pid: 100, type: "call", interface: "Window", member: "atob", value: "ok" },
    ]);
    writeJsonl(path.join(trace_root, "jscall", "trace_jscall_process_100.jsonl"), [
      { type: "trace_init", pid: 100, log: "jscall" },
      { seq: 1, ts: 1001, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 250, exception: false },
      { seq: 0, ts: 1002, pid: 100, type: "jscall_degraded", reason: "queue_high_water", pending_bytes: 33554432 },
    ]);
    // Create a sparse >16MB .bin file (16B header + 1,100,000 * 16B = 17,600,016 B)
    const bigBinPath = path.join(trace_root, "jscall", "trace_jscall_process_100.bin");
    const fd = fs.openSync(bigBinPath, "w");
    try {
      fs.writeSync(fd, Buffer.from("JSCT\x01\x00\x20\x00\x20\x00\x00\x00\x00\x00\x00\x00", "latin1"), 0, 16, 0);
      fs.ftruncateSync(fd, 16 + 1_100_000 * 16);
    } finally {
      fs.closeSync(fd);
    }

    const r1 = (getSummary({ session_id }, mgr) as any).structuredContent;
    assert.equal(r1.degraded, true);
    assert.ok(r1.degraded_reasons.includes("queue_high_water"));
    assert.equal(r1.logs.jscall.degraded, true);
    assert.equal(r1.logs.jscall.jsct["100"].slots, 1_100_000);
    assert.equal(r1.logs.jscall.jsct["100"].paired_skipped, "bin_gt_16mb");
    assert.ok(fs.existsSync(path.join(trace_root, "_mcp_summary_cache.json")));

    // Second call hits cache and returns identical counts
    const r2 = (getSummary({ session_id }, mgr) as any).structuredContent;
    assert.equal(r2.logs.domtrace.lines, r1.logs.domtrace.lines);
    assert.equal(r2.logs.jscall.call_stats.total_calls, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("F1-F8 + F38 + E3 + E8: get_records filters, object where.contains, exclude_fields, max_bytes_per_field=0", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix3-rec-"));
  try {
    const { mgr, session_id, trace_root } = mkSession(tmp);
    const longVal = "A".repeat(200);
    writeJsonl(path.join(trace_root, "run.jsonl"), [
      { type: "context_init", pid: 20, context_id: 200, url: "https://ex.test/page", frame_url: "https://ex.test/page", realm_kind: "window", ts: 1000 },
      {
        seq: 10, ts: 1001, pid: 20, context_id: 200, type: "call", interface: "GPUAdapter", member: "requestDevice",
        value: { feature: "shader-f16", vendor: "apple" }, args: [{ label: "main-gpu" }],
        stack: [{ func: "initGpu", file: "https://ex.test/app.js", line: 1, col: 45000 }],
      },
      {
        seq: 11, ts: 1002, pid: 20, context_id: 200, type: "get", interface: "GPU", member: "get wgslLanguageFeatures",
        value: longVal,
        stack: [{ func: "checkGpu", file: "https://ex.test/app.js", line: 1, col: 46000 }],
      },
      {
        seq: 12, ts: 1003, pid: 20, context_id: 200, type: "call", interface: "Navigator", member: "vibrate",
        exception: "NotAllowedError: blocked", exception_detail: { name: "NotAllowedError", message: "blocked", code: 0 },
        stack: [{ func: "probe", file: "https://ex.test/app.js", line: 1, col: 90000 }],
      },
      {
        seq: 13, ts: 1004, pid: 20, context_id: 200, type: "get", interface: "Window", member: "get window",
        value: "[Object Window]",
        stack: [{ func: "noise", file: "https://ex.test/app.js", line: 1, col: 100 }],
      },
    ]);

    // Wildcard interface "GPU*" + exclude_fields
    const gpuRes = (getRecords({
      session_id,
      filters: { interface: "GPU*" },
      exclude_fields: ["stack", "thisObj"],
      max_bytes_per_field: 0,
    }, mgr) as any).structuredContent;
    assert.equal(gpuRes.records.length, 2);
    assert.equal(gpuRes.records[0].stack, undefined);
    // E8: max_bytes_per_field=0 disables 80-char truncation even in compact mode
    assert.equal(gpuRes.records[1].value, longVal);

    // Multi-interface + exclude_interfaces + since_seq/until_seq
    const rangeRes = (getRecords({
      session_id,
      since_seq: 10,
      until_seq: 12,
      filters: { exclude_interfaces: ["Window"] },
    }, mgr) as any).structuredContent;
    assert.equal(rangeRes.records.length, 3);

    // F4: where.value.contains on JSON object value
    const objContains = (getRecords({
      session_id,
      where: { value: { contains: "shader-f16" }, seq: { gte: 10, lte: 11 } },
    }, mgr) as any).structuredContent;
    assert.equal(objContains.records.length, 1);
    assert.equal(objContains.records[0].seq, 10);

    // F6/F7: exception_name + stack_func + stack_col range
    const excRes = (getRecords({
      session_id,
      filters: { exception_name: "NotAllowedError", stack_func: "probe", stack_col_gte: 80000, stack_col_lte: 95000 },
    }, mgr) as any).structuredContent;
    assert.equal(excRes.records.length, 1);
    assert.equal(excRes.records[0].seq, 12);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("F9-F17 + F36: get_messages filters & get_decision_probe summary default, exclude, args_path, after_window_size", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix3-msg-"));
  try {
    const { mgr, session_id, trace_root } = mkSession(tmp);
    writeJsonl(path.join(trace_root, "run.jsonl"), [
      { type: "context_init", pid: 30, context_id: 300, url: "https://a.test/", frame_url: "https://a.test/", realm_kind: "window", ts: 1000 },
      { seq: 1, ts: 1001, pid: 30, context_id: 300, type: "get", interface: "Window", member: "get window", value: "[Object Window]" },
      { seq: 2, ts: 1002, pid: 30, context_id: 300, type: "get", interface: "Navigator", member: "get userAgent", value: "Chrome/149" },
      { seq: 3, ts: 1003, pid: 30, context_id: 300, type: "call", interface: "Window", member: "postMessage", origin_call_id: 50, args: [JSON.stringify({ event: "interactiveBegin", token: "T123" }), "*"] },
      { seq: 4, ts: 1004, pid: 30, context_id: 300, type: "call", interface: "SubtleCrypto", member: "digest", args: ["SHA-256"] },
      { seq: 5, ts: 1005, pid: 30, context_id: 300, type: "call", interface: "Worker", member: "postMessage", origin_call_id: 51, args: [{ event: "workerPing", id: 9 }] },
    ]);

    // get_messages with data_event + include_payload + max_preview_bytes=0
    const msgs = (getMessages({
      session_id,
      data_event: "interactiveBegin",
      direction: "send",
      include_payload: true,
      max_preview_bytes: 0,
    }, mgr) as any).structuredContent;
    assert.equal(msgs.returned, 1);
    assert.equal(msgs.messages[0].data_event, "interactiveBegin");
    assert.equal(msgs.messages[0].payload.token, "T123");

    // get_decision_probe default detail='summary' + exclude + args_path + after_window_size
    const probeSum = (getDecisionProbe({
      session_id,
      member: "postMessage",
      args_path: "0.event",
      args_equals: "interactiveBegin",
      exclude: ["Window.get window"],
      after_window_size: 5,
    }, mgr) as any).structuredContent;
    assert.equal(probeSum.detail, "summary");
    assert.equal(probeSum.decision.seq, 3);
    assert.equal(probeSum.preceding_reads, undefined); // compact summary default!
    assert.ok(probeSum.top_preceding_apis.some((x: any) => x.api === "Navigator.get userAgent"));
    assert.ok(!probeSum.top_preceding_apis.some((x: any) => x.api === "Window.get window"));
    assert.ok(probeSum.top_following_apis.some((x: any) => x.api === "SubtleCrypto.digest"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("F18-F21 + F23-F28 + F30-F34 + E1: call_detail, calls_by_func, list_scripts, http url_regex/encrypted_body, blob list/verify, search_all", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix3-tools-"));
  try {
    const { mgr, session_id, trace_root } = mkSession(tmp);
    const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    assert.match(`script_${sha}_42.js`, /^(script|eval)_[0-9a-f]{16,64}_\d+\.js$/);
    fs.mkdirSync(path.join(trace_root, "jscall"), { recursive: true });
    fs.writeFileSync(path.join(trace_root, "jscall", `script_${sha}_42.js`), "function outer(){ return inner(); }\n", "utf8");
    writeJsonl(path.join(trace_root, "jscall", "trace_jscall_process_40.dict.jsonl"), [
      { func_id: 1, name: "outer", url: "https://app.test/main.js", line: 1, column: 0, sha256: sha, kind: "script" },
      { func_id: 2, name: "inner", url: "https://app.test/main.js", line: 1, column: 20, sha256: sha, kind: "script" },
    ]);
    writeJsonl(path.join(trace_root, "jscall", "trace_jscall_process_40.jsonl"), [
      { type: "trace_init", pid: 40, log: "jscall" },
      { seq: 1, ts: 2000, pid: 40, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 500, exception: false },
      { seq: 2, ts: 2001, pid: 40, origin_call_id: 1, type: "call", kind: "Scripted fun_call", func_id: 2, duration_us: 120, exception: true },
      { seq: 3, ts: 2001, pid: 40, origin_call_id: 2, type: "exception_throw", name: "RangeError", message: "bad offset" },
    ]);
    mkBin(path.join(trace_root, "jscall", "trace_jscall_process_40.bin"), [
      [1, 0, 0, 0],
      [2, 0, 1, 0],
      [2, 120, (2 << 16) | 2, 1],
      [1, 500, (1 << 16) | 1, 1],
    ]);

    // F18 + F21: get_call_detail with ancestors shorthand + include_exceptions
    const detail = (getCallDetail({ session_id, pid: 40, call_id: 2, ancestors: 5, include_exceptions: true }, mgr) as any).structuredContent;
    assert.equal(detail.ancestors.count, 1);
    assert.equal(detail.ancestors.chain[0].call_id, 1);
    assert.equal(detail.exceptions.length, 1);
    assert.equal(detail.exceptions[0].name, "RangeError");

    // F19: get_calls_by_func
    const byFunc = (getCallsByFunc({ session_id, func_id: 2, exception_only: true }, mgr) as any).structuredContent;
    assert.equal(byFunc.total_calls_matched, 1);
    assert.equal(byFunc.calls[0].call_id, 2);

    // F25: list_scripts trigger_func_id
    const scripts = (listScripts({ session_id, trigger_func_id: 2 }, mgr) as any).structuredContent;
    assert.equal(scripts.scripts.length, 1);
    assert.equal(scripts.scripts[0].sha256, sha);

    // F30 + F31: get_blob list + min_nonzero + verify_sha256
    fs.mkdirSync(path.join(trace_root, "blobs"), { recursive: true });
    const zBuf = Buffer.alloc(16, 0);
    const nzBuf = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const nzSha = crypto.createHash("sha256").update(nzBuf).digest("hex");
    fs.writeFileSync(path.join(trace_root, "blobs", "zero_16.bin"), zBuf);
    fs.writeFileSync(path.join(trace_root, "blobs", "nz_8.bin"), nzBuf);
    const blobList = (getBlob({ session_id, list: true, min_nonzero: 4 }, mgr) as any).structuredContent;
    assert.equal(blobList.total, 1);
    assert.equal(blobList.blobs[0].full_ref, "blobs/nz_8.bin");
    const blobVer = (getBlob({ session_id, full_ref: "blobs/nz_8.bin", verify_sha256: nzSha.slice(0, 16) }, mgr) as any).structuredContent;
    assert.equal(blobVer.sha256_match, true);

    // F26 + F28: get_http_flows url_regex + get_request_detail encrypted_body
    const hpDir = path.join(trace_root, "http_packet");
    fs.mkdirSync(hpDir, { recursive: true });
    // High-entropy opaque ciphertext (>64 chars, no whitespace, not JSON)
    const opaqueCipher = crypto.randomBytes(96).toString("base64");
    writeJsonl(path.join(hpDir, "index.jsonl"), [
      { requestId: "req-1", method: "POST", url: "https://cf.test/cdn-cgi/challenge-platform/eb/v1", status: 200, contentType: "text/plain", file: "req-1.json", startMs: 100, endMs: 120 },
      { requestId: "req-2", method: "GET", url: "https://cf.test/api/plain.json", status: 200, contentType: "application/json", file: "req-2.json", startMs: 130, endMs: 140 },
    ]);
    fs.writeFileSync(path.join(hpDir, "req-1.json"), JSON.stringify({
      requestId: "req-1", method: "POST", url: "https://cf.test/cdn-cgi/challenge-platform/eb/v1", status: 200,
      responseHeaders: { "content-type": "text/plain" },
      responseBody: { text: opaqueCipher, bytes: opaqueCipher.length },
    }), "utf8");
    fs.writeFileSync(path.join(hpDir, "req-2.json"), JSON.stringify({
      requestId: "req-2", method: "GET", url: "https://cf.test/api/plain.json", status: 200,
      responseHeaders: { "content-type": "application/json" },
      responseBody: { text: JSON.stringify({ ok: true, items: [1, 2, 3] }), bytes: 28 },
    }), "utf8");
    const flows = (await getHttpFlows({ session_id, filters: { url_regex: "/eb/v\\d+$" } }, mgr) as any).structuredContent;
    assert.equal(flows.flows.length, 1);
    assert.equal(flows.flows[0].request_key, "req-1");
    const encDetail = (await getRequestDetail({ session_id, request_key: "req-1" }, mgr) as any).structuredContent;
    assert.equal(encDetail.encrypted_body, true);
    const plainDetail = (await getRequestDetail({ session_id, request_key: "req-2" }, mgr) as any).structuredContent;
    assert.equal(plainDetail.encrypted_body, undefined);

    // F32 + F33 + F34: search_all with regex + export_path
    writeJsonl(path.join(trace_root, "run.jsonl"), [
      { seq: 1, ts: 2000, pid: 40, type: "get", interface: "Navigator", member: "get webdriver", value: false },
    ]);
    const exportFile = path.join(tmp, "exported.jsonl");
    const srch = (searchAll({ session_id, query: "RangeError|webdriver", regex: true, export_path: exportFile }, mgr) as any).structuredContent;
    assert.equal(srch.total_found, 2);
    assert.equal(srch.exported_count, 2);
    assert.equal(fs.readFileSync(exportFile, "utf8").trim().split("\n").length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
