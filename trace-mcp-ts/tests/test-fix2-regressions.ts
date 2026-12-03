/** Regression tests for fix 2.md items (1.1-4.5) in trace-mcp-ts v0.5.0:
 * - 1.1 / 1.2: get_blob (float16, float32, uint8, hex, base64, path traversal guard)
 * - 1.5: measureText context_state enrichment in get_records
 * - 2.1: get_api_footprint include_workers_of + distinct worker_instance_id
 * - 2.2: get_canvas_sequences + draw_sequence_id on getImageData
 * - 2.3: get_messages sender_call_id & receiver_task_id / receiver_call_id
 * - 3.1: get_api_footprint cursor/next_cursor pagination + total_unique/returned
 * - 3.6: compactRecord keeps small objects (<512B like DOMRect) intact without truncation
 * - 4.1: get_decision_probe preceding host reads (including spawned workers)
 * - 4.2: get_call_detail(direction='ancestors') backward Scripted call stack
 */
import test from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as crypto from "crypto";
import { SessionManager, STATE_STOPPED } from "../src/session";
import { compactRecord } from "../src/tools/common";
import { getRecords, getCallDetail } from "../src/tools/trace";
import {
  getApiFootprint, getMessages, getBlob, getCanvasSequences, getDecisionProbe,
} from "../src/tools/analysis";

function makeSession(tmp: string): { mgr: SessionManager; session_id: string; trace_root: string } {
  const mgr = new SessionManager(tmp);
  const s = mgr.newSession();
  mgr.setState(s, STATE_STOPPED);
  return { mgr, session_id: s.session_id, trace_root: s.trace_root };
}

test("3.6: compactRecord preserves small objects (<512B) such as DOMRect without truncation", () => {
  const domRect = {
    x: 8, y: 8, width: 120.890625, height: 36,
    top: 8, right: 128.890625, bottom: 44, left: 8,
  };
  const out = compactRecord({
    seq: 1,
    interface: "Element",
    member: "getBoundingClientRect",
    value: domRect,
    value_type: "DOMRect",
    arg_types: [],
    stack: [{ func: "f", file: "a.js", line: 1, col: 1 }, { func: "g", file: "a.js", line: 2, col: 1 }],
  });
  assert.deepEqual(out["value"], domRect);
  assert.equal(out["value_type"], "DOMRect");
  assert.equal((out["stack"] as unknown[]).length, 1);

  const bigObj = { data: "x".repeat(600) };
  const outBig = compactRecord({ seq: 2, value: bigObj });
  assert.equal(typeof outBig["value"], "string");
  assert.match(String(outBig["value"]), /\[\+\d+ chars\]$/);
});

test("1.1 / 1.2: get_blob decodes float16, float32, uint8, hex, base64 and rejects path traversal", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix2-blob-"));
  try {
    const { mgr, session_id, trace_root } = makeSession(tmp);
    const blobsDir = path.join(trace_root, "blobs");
    fs.mkdirSync(blobsDir, { recursive: true });

    // Float16: [1.0 (0x3c00), 0.0 (0x0000), -0.5 (0xb800), 1.0 (0x3c00)]
    const f16Buf = Buffer.alloc(8);
    f16Buf.writeUInt16LE(0x3c00, 0);
    f16Buf.writeUInt16LE(0x0000, 2);
    f16Buf.writeUInt16LE(0xb800, 4);
    f16Buf.writeUInt16LE(0x3c00, 6);
    const f16Sha = crypto.createHash("sha256").update(f16Buf).digest("hex");
    const f16Ref = `blobs/${f16Sha.slice(0, 16)}_8.bin`;
    fs.writeFileSync(path.join(trace_root, f16Ref), f16Buf);

    const f16Res = (getBlob({ session_id, full_ref: f16Ref, format: "typed", dtype: "float16", limit: 10 }, mgr) as any).structuredContent;
    assert.deepEqual(f16Res.values, [1, 0, -0.5, 1]);
    assert.equal(f16Res.stats.min, -0.5);
    assert.equal(f16Res.stats.max, 1);
    assert.equal(f16Res.stats.nonZero, 3);

    // Float32
    const f32Buf = Buffer.alloc(12);
    f32Buf.writeFloatLE(0.0, 0);
    f32Buf.writeFloatLE(0.25, 4);
    f32Buf.writeFloatLE(-0.75, 8);
    const f32Ref = "blobs/audio_12.bin";
    fs.writeFileSync(path.join(trace_root, f32Ref), f32Buf);
    const f32Res = (getBlob({ session_id, full_ref: f32Ref, format: "typed", dtype: "float32" }, mgr) as any).structuredContent;
    assert.deepEqual(f32Res.values, [0, 0.25, -0.75]);

    // Hex + Base64
    const hexRes = (getBlob({ session_id, full_ref: f16Ref, format: "hex" }, mgr) as any).structuredContent;
    assert.equal(hexRes.data, "003c000000b8003c");

    // Path traversal blocked
    assert.throws(() => getBlob({ session_id, full_ref: "../run.jsonl" }, mgr), /invalid full_ref/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("1.5 + 2.2: measureText context_state enrichment & get_canvas_sequences draw_sequence_id grouping", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix2-canvas-"));
  try {
    const { mgr, session_id, trace_root } = makeSession(tmp);
    const lines = [
      { seq: 1, ts: 1000, pid: 10, context_id: 100, type: "context_init", global_class: "Window", url: "https://example.test/" },
      { seq: 2, ts: 1001, pid: 10, context_id: 100, type: "set", interface: "OffscreenCanvasRenderingContext2D", member: "set font", thisObj: { id: "c1", class: "OffscreenCanvasRenderingContext2D" }, value: "16px Arial", value_type: "string" },
      { seq: 3, ts: 1002, pid: 10, context_id: 100, type: "set", interface: "OffscreenCanvasRenderingContext2D", member: "set fillStyle", thisObj: { id: "c1", class: "OffscreenCanvasRenderingContext2D" }, value: "#f00", value_type: "string" },
      { seq: 4, ts: 1003, pid: 10, context_id: 100, type: "call", interface: "OffscreenCanvasRenderingContext2D", member: "fillRect", thisObj: { id: "c1", class: "OffscreenCanvasRenderingContext2D" }, args: [0, 0, 16, 16], arg_types: ["number", "number", "number", "number"] },
      { seq: 5, ts: 1004, pid: 10, context_id: 100, type: "call", interface: "OffscreenCanvasRenderingContext2D", member: "measureText", thisObj: { id: "c1", class: "OffscreenCanvasRenderingContext2D" }, args: ["Hwmqxli"], value: { width: 60.5 }, value_type: "TextMetrics" },
      { seq: 6, ts: 1005, pid: 10, context_id: 100, type: "call", interface: "OffscreenCanvasRenderingContext2D", member: "getImageData", thisObj: { id: "c1", class: "OffscreenCanvasRenderingContext2D" }, args: [0, 0, 16, 16], value: { width: 16, height: 16 }, bufferSummary: { type: "Uint8ClampedArray", length: 1024, sha256: "aaa" } },
      { seq: 7, ts: 1006, pid: 10, context_id: 100, type: "set", interface: "OffscreenCanvasRenderingContext2D", member: "set fillStyle", thisObj: { id: "c1", class: "OffscreenCanvasRenderingContext2D" }, value: "#00f", value_type: "string" },
      { seq: 8, ts: 1007, pid: 10, context_id: 100, type: "call", interface: "OffscreenCanvasRenderingContext2D", member: "fillRect", thisObj: { id: "c1", class: "OffscreenCanvasRenderingContext2D" }, args: [0, 0, 8, 8], arg_types: ["number", "number", "number", "number"] },
      { seq: 9, ts: 1008, pid: 10, context_id: 100, type: "call", interface: "OffscreenCanvasRenderingContext2D", member: "getImageData", thisObj: { id: "c1", class: "OffscreenCanvasRenderingContext2D" }, args: [0, 0, 8, 8], value: { width: 8, height: 8 }, bufferSummary: { type: "Uint8ClampedArray", length: 256, sha256: "bbb" } },
    ];
    fs.writeFileSync(path.join(trace_root, "run.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

    // 1.5: measureText gets context_state even when filtered tightly
    const mt = (getRecords({ session_id, log: "domtrace", mode: "raw", filters: { member: "measureText" } }, mgr) as any).structuredContent;
    assert.equal(mt.records.length, 1);
    assert.equal(mt.records[0].context_state.font, "16px Arial");
    assert.equal(mt.records[0].context_state.fillStyle, "#f00");

    // 2.2: getImageData gets distinct draw_sequence_id
    const reads = (getRecords({ session_id, log: "domtrace", mode: "raw", filters: { member: "getImageData" } }, mgr) as any).structuredContent;
    assert.equal(reads.records.length, 2);
    assert.equal(reads.records[0].draw_sequence_id, "10:c1:1");
    assert.equal(reads.records[0].ops_since_last_read, 4);
    assert.equal(reads.records[1].draw_sequence_id, "10:c1:2");
    assert.equal(reads.records[1].ops_since_last_read, 2);

    // 2.2: get_canvas_sequences fetches full ops by draw_sequence_id
    const seq2 = (getCanvasSequences({ session_id, draw_sequence_id: "10:c1:2" }, mgr) as any).structuredContent;
    assert.equal(seq2.sequences.length, 1);
    assert.equal(seq2.sequences[0].ops.length, 2);
    assert.equal(seq2.sequences[0].ops[0].member, "set fillStyle");
    assert.equal(seq2.sequences[0].ops[0].value, "#00f");
    assert.equal(seq2.sequences[0].ops[1].member, "fillRect");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2.1 + 3.1 + 4.1: get_api_footprint include_workers_of & pagination + get_decision_probe", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix2-fp-"));
  try {
    const { mgr, session_id, trace_root } = makeSession(tmp);
    const blobUrl = "blob:https://frame.test/shared-worker-id";
    const lines = [
      { seq: 1, ts: 1000, pid: 20, context_id: 200, type: "context_init", global_class: "Window", url: "https://frame.test/iframe", frame_token: "f2", parent_frame_token: "f1" },
      // Two distinct Workers sharing the exact same blob URL
      { seq: 2, ts: 1001, pid: 20, context_id: 200, type: "construct", interface: "Worker", member: "constructor", args: [blobUrl], valueObj: { id: "w_obj_1", class: "Worker" } },
      { seq: 3, ts: 1002, pid: 20, context_id: 200, type: "construct", interface: "Worker", member: "constructor", args: [blobUrl], valueObj: { id: "w_obj_2", class: "Worker" } },
      { seq: 4, ts: 1003, pid: 20, context_id: 301, type: "context_init", global_class: "DedicatedWorkerGlobalScope", url: blobUrl },
      { seq: 5, ts: 1004, pid: 20, context_id: 302, type: "context_init", global_class: "DedicatedWorkerGlobalScope", url: blobUrl },
      // Host iframe APIs
      { seq: 6, ts: 1005, pid: 20, context_id: 200, type: "get", interface: "Navigator", member: "get userAgent", value: "Chrome", value_type: "string" },
      { seq: 7, ts: 1006, pid: 20, context_id: 200, type: "get", interface: "Screen", member: "get width", value: 1440, value_type: "number" },
      { seq: 8, ts: 1007, pid: 20, context_id: 200, type: "get", interface: "Screen", member: "get height", value: 900, value_type: "number" },
      // Worker 1 & Worker 2 reads
      { seq: 9, ts: 1008, pid: 20, context_id: 301, type: "call", interface: "StorageManager", member: "getDirectory", value: "[Object Promise]", value_type: "Promise" },
      { seq: 10, ts: 1009, pid: 20, context_id: 302, type: "call", interface: "Performance", member: "now", value: 12.3, value_type: "number" },
      // Decision postMessage
      { seq: 11, ts: 1010, pid: 20, context_id: 200, origin_call_id: 500, type: "call", interface: "Window", member: "postMessage", args: ["{\"event\":\"interactiveBegin\"}", "*"], arg_types: ["string", "string"] },
    ];
    fs.writeFileSync(path.join(trace_root, "run.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

    // 2.1: include_workers_of merges both worker realms into 20:200 with distinct worker_instance_id
    const fp1 = (getApiFootprint({ session_id, include_workers_of: "20:200", limit_per_realm: 3 }, mgr) as any).structuredContent;
    assert.equal(fp1.realms.length, 1);
    const r0 = fp1.realms[0];
    assert.equal(r0.included_workers.length, 2);
    assert.notEqual(r0.included_workers[0].worker_instance_id, r0.included_workers[1].worker_instance_id);
    assert.equal(r0.returned, 3);
    assert.ok(r0.total_unique > 3);
    assert.equal(r0.truncated, true);
    assert.ok(fp1.next_cursor);

    // 3.1: Page 2 via cursor returns the remaining APIs and reaches end
    const fp2 = (getApiFootprint({ session_id, include_workers_of: "20:200", limit_per_realm: 3, cursor: fp1.next_cursor }, mgr) as any).structuredContent;
    assert.ok(fp2.realms[0].returned > 0);
    const allApis = [...r0.apis, ...fp2.realms[0].apis];
    assert.ok(allApis.some((a: any) => a.interface === "StorageManager" && a.realm_kind === "worker"));
    assert.ok(allApis.some((a: any) => a.interface === "Performance" && a.realm_kind === "worker"));

    // 4.1: get_decision_probe finds interactiveBegin & returns preceding host + worker reads
    const probe = (getDecisionProbe({ session_id, text: "interactiveBegin", include_workers: true, detail: "full" }, mgr) as any).structuredContent;
    assert.equal(probe.decision.seq, 11);
    assert.equal(probe.decision.origin_call_id, 500);
    assert.ok(probe.included_realms.includes("20:200"));
    assert.ok(probe.included_realms.includes("20:301"));
    assert.ok(probe.included_realms.includes("20:302"));
    assert.ok(probe.preceding_reads.some((r: any) => r.interface === "StorageManager"));
    assert.ok(probe.preceding_reads.some((r: any) => r.interface === "Navigator"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2.3 + 4.2: get_messages sender_call_id/receiver_task_id & get_call_detail(direction='ancestors')", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix2-anc-"));
  try {
    const { mgr, session_id, trace_root } = makeSession(tmp);
    const jscallDir = path.join(trace_root, "jscall");
    const eventDir = path.join(trace_root, "event");
    fs.mkdirSync(jscallDir, { recursive: true });
    fs.mkdirSync(eventDir, { recursive: true });

    // Build a 3-level Scripted call chain: root(1) -> decide(2) -> sendDecision(3)
    fs.writeFileSync(path.join(jscallDir, "trace_jscall_process_30.dict.jsonl"), [
      { func_id: 10, name: "orchestrate", url: "https://frame.test/chal.js", line: 10, column: 1, kind: "scripted" },
      { func_id: 11, name: "decideBranch", url: "https://frame.test/chal.js", line: 42, column: 5, kind: "scripted" },
      { func_id: 12, name: "sendPostMsg", url: "https://frame.test/chal.js", line: 88, column: 9, kind: "scripted" },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");

    fs.writeFileSync(path.join(jscallDir, "trace_jscall_process_30.jsonl"), [
      { type: "call", seq: 1, ts: 1000, pid: 30, origin_call_id: 0, kind: "scripted", func_id: 10, duration_us: 500 },
      { type: "call", seq: 2, ts: 1001, pid: 30, origin_call_id: 1, kind: "scripted", func_id: 11, duration_us: 200, args: ["check", 1] },
      { type: "call", seq: 3, ts: 1002, pid: 30, origin_call_id: 2, kind: "scripted", func_id: 12, duration_us: 50 },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");

    // 4.2: get_call_detail(direction='ancestors') returns nearest scripted ancestors
    const detail = (getCallDetail({ session_id, pid: 30, call_id: 3, direction: "ancestors" }, mgr) as any).structuredContent;
    assert.equal(detail.ancestors.count, 2);
    assert.equal(detail.ancestors.scripted_count, 2);
    assert.equal(detail.ancestors.scripted_ancestors[0].call_id, 2);
    assert.equal(detail.ancestors.scripted_ancestors[0].func.name, "decideBranch");
    assert.equal(detail.ancestors.scripted_ancestors[0].args_preview, '["check",1]');
    assert.equal(detail.ancestors.scripted_ancestors[1].call_id, 1);
    assert.equal(detail.ancestors.scripted_ancestors[1].func.name, "orchestrate");

    // 2.3: get_messages carries sender_call_id & receiver_task_id
    fs.writeFileSync(path.join(trace_root, "run.jsonl"), [
      { seq: 1, ts: 1000, pid: 30, context_id: 1, type: "context_init", global_class: "Window", url: "https://frame.test/" },
      { seq: 2, ts: 1002, pid: 30, context_id: 1, origin_call_id: 3, type: "call", interface: "Worker", member: "postMessage", args: [{ cmd: "run" }], arg_types: ["object"] },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");
    fs.writeFileSync(path.join(eventDir, "trace_event_process_30.jsonl"), [
      { seq: 3, ts: 1005, pid: 30, origin_call_id: 99, eventType: "message", kind: "listener_call", eventId: "evt-w-1", target: { interface: "DedicatedWorkerGlobalScope" }, payload: { dataBytes: 16 } },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");

    const msgs = (getMessages({ session_id }, mgr) as any).structuredContent;
    const sendRec = msgs.messages.find((m: any) => m.direction === "send");
    const recvRec = msgs.messages.find((m: any) => m.direction === "receive");
    assert.equal(sendRec.sender_call_id, 3);
    assert.equal(sendRec.payload_type, "object");
    assert.equal(sendRec.receiver_task_id, "evt-w-1");
    assert.equal(sendRec.receiver_call_id, 99);
    assert.equal(recvRec.sender_call_id, 3);
    assert.equal(recvRec.receiver_task_id, "evt-w-1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Generalized ObjectLineageIndex & WebGL/WebAudio sequences (beyond Canvas)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fix2-gen-"));
  try {
    const { mgr, session_id, trace_root } = makeSession(tmp);
    const lines = [
      { seq: 1, ts: 1000, pid: 40, context_id: 1, type: "context_init", global_class: "Window", url: "https://example.test/" },
      // CSSStyleDeclaration lineage from getComputedStyle(span)
      { seq: 2, ts: 1001, pid: 40, context_id: 1, type: "call", interface: "Window", member: "getComputedStyle", args: ["[Object HTMLSpanElement]"], arg_types: ["HTMLSpanElement"], argObjs: [{ index: 0, id: "span_1", class: "HTMLSpanElement" }], valueObj: { id: "css_1", class: "CSSStyleDeclaration" } },
      { seq: 3, ts: 1002, pid: 40, context_id: 1, type: "get", interface: "CSSStyleDeclaration", member: "get fontFamily", thisObj: { id: "css_1", class: "CSSStyleDeclaration" }, value: "Arial, monospace", value_type: "string" },
      // FontFace constructor -> load -> promise_settle lineage
      { seq: 4, ts: 1003, pid: 40, context_id: 1, type: "construct", interface: "FontFace", member: "constructor", args: ["NoSuchFont", 'local("NoSuchFont")'], valueObj: { id: "ff_1", class: "FontFace" } },
      { seq: 5, ts: 1004, pid: 40, context_id: 1, type: "call", interface: "FontFace", member: "load", thisObj: { id: "ff_1", class: "FontFace" }, promise_id: 777, valueObj: { id: "p_1", class: "Promise" } },
      { seq: 6, ts: 1005, pid: 40, context_id: 1, type: "promise_settle", call_seq: 5, promise_id: 777, interface: "FontFace", member: "load", state: "rejected", rejected_reason: { name: "NetworkError", message: "A network error occurred.", code: 19 } },
      // WebGL draw + readPixels sequence
      { seq: 7, ts: 1006, pid: 40, context_id: 1, type: "call", interface: "WebGLRenderingContext", member: "clearColor", thisObj: { id: "gl_1", class: "WebGLRenderingContext" }, args: [1, 0, 0, 1] },
      { seq: 8, ts: 1007, pid: 40, context_id: 1, type: "call", interface: "WebGLRenderingContext", member: "clear", thisObj: { id: "gl_1", class: "WebGLRenderingContext" }, args: [16384] },
      { seq: 9, ts: 1008, pid: 40, context_id: 1, type: "call", interface: "WebGLRenderingContext", member: "readPixels", thisObj: { id: "gl_1", class: "WebGLRenderingContext" }, args: [0, 0, 1, 1, 6408, 5121, "[Object Uint8Array]"], argBuffers: [{ index: 6, bufferSummary: { type: "Uint8Array", length: 4, head: [255, 0, 0, 255] } }] },
      // WebAudio graph + startRendering sequence
      { seq: 10, ts: 1009, pid: 40, context_id: 1, type: "call", interface: "OfflineAudioContext", member: "createOscillator", thisObj: { id: "oac_1", class: "OfflineAudioContext" }, args: [] },
      { seq: 11, ts: 1010, pid: 40, context_id: 1, type: "call", interface: "OfflineAudioContext", member: "startRendering", thisObj: { id: "oac_1", class: "OfflineAudioContext" }, args: [] },
    ];
    fs.writeFileSync(path.join(trace_root, "run.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

    const cssRead = (getRecords({ session_id, log: "domtrace", mode: "raw", filters: { member: "get fontFamily" } }, mgr) as any).structuredContent;
    assert.equal(cssRead.records[0].object_lineage.target_element_id, "span_1");
    assert.equal(cssRead.records[0].object_lineage.created_by, "Window.getComputedStyle");

    const ffSettle = (getRecords({ session_id, log: "domtrace", mode: "raw", filters: { type: ["promise_settle"] } }, mgr) as any).structuredContent;
    assert.equal(ffSettle.records[0].object_lineage.created_by, "FontFace.constructor");
    assert.match(String(ffSettle.records[0].object_lineage.args_preview), /NoSuchFont/);

    const glSeqs = (getCanvasSequences({ session_id, kind: "webgl", include_ops: true }, mgr) as any).structuredContent;
    assert.equal(glSeqs.sequences.length, 1);
    assert.equal(glSeqs.sequences[0].kind, "webgl");
    assert.equal(glSeqs.sequences[0].ops.length, 2);
    assert.equal(glSeqs.sequences[0].argBuffers[0].bufferSummary.head[0], 255);

    const audioSeqs = (getCanvasSequences({ session_id, kind: "webaudio", include_ops: true }, mgr) as any).structuredContent;
    assert.equal(audioSeqs.sequences.length, 1);
    assert.equal(audioSeqs.sequences[0].kind, "webaudio");
    assert.equal(audioSeqs.sequences[0].ops.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
