import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

import { resolveProfile, profileNames } from "../src/profiles";
import { appendAlgoJitFlags } from "../src/chrome";
import { SessionManager, STATE_STOPPED } from "../src/session";
import { sliceAlgoTrace } from "../src/tools/analysis";
import { getRequestDetail } from "../src/tools/net";
import { getSummary } from "../src/tools/trace";

function makeMgr(root: string): SessionManager {
  const mgr = new SessionManager(root, "/bin/true");
  const s = mgr.newSession();
  mgr.setState(s, STATE_STOPPED);
  return mgr;
}

test("v0.8.0: algo profile & automatic V8 JIT suppression flags", () => {
  assert.ok(profileNames().includes("algo"));
  const algoEnv = resolveProfile("algo");
  assert.equal(algoEnv["MOZ_DOM_ALGO_TRACE"], "1");
  assert.equal(algoEnv["MOZ_DOM_ALGO_ANCHORS"], "1");
  assert.equal(algoEnv["MOZ_DOM_WASM_MEM_BYTES"], "256");

  const fullEnv = resolveProfile("full");
  assert.equal(fullEnv["MOZ_DOM_ALGO_ANCHORS"], "1");
  assert.equal(fullEnv["MOZ_DOM_WASM_MEM_BYTES"], "256");

  // Auto-inject --js-flags=--no-sparkplug --no-maglev --no-turbofan for algo profile
  const argv1 = ["Chromium", "--no-sandbox"];
  appendAlgoJitFlags(argv1, algoEnv);
  assert.ok(argv1.includes("--js-flags=--no-sparkplug --no-maglev --no-turbofan"));

  // Merge cleanly with existing --js-flags
  const argv2 = ["Chromium", "--js-flags=--expose-gc"];
  appendAlgoJitFlags(argv2, algoEnv);
  assert.equal(argv2[1], "--js-flags=--expose-gc --no-sparkplug --no-maglev --no-turbofan");

  // Do NOT inject for regular full profile (keeps JIT intact)
  const argv3 = ["Chromium", "--no-sandbox"];
  appendAlgoJitFlags(argv3, fullEnv);
  assert.equal(argv3.length, 2);
});

test("v0.8.0: slice_algo_trace anchors, ops_and_io, wasm_io, request_key resolution & VM noise folding", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "trace_v080_algo_"));
  try {
    const mgr = makeMgr(root);
    const s = mgr.listSessions()[0];
    const tr = String(s.trace_root);
    fs.mkdirSync(path.join(tr, "algo"), { recursive: true });
    fs.mkdirSync(path.join(tr, "wasm"), { recursive: true });
    fs.mkdirSync(path.join(tr, "jscall"), { recursive: true });
    fs.mkdirSync(path.join(tr, "http_packet"), { recursive: true });

    // Func dict
    fs.writeFileSync(
      path.join(tr, "jscall", "trace_jscall_process_4242.dict.jsonl"),
      JSON.stringify({ func_id: 7, name: "rc4Encrypt", url: "https://target.test/app.js", line: 10, column: 2 }) + "\n",
    );

    // Algo trace: JSON.stringify -> VM dispatch noise -> BitwiseXor -> S-Box lookup -> Math.imul -> net_sink
    const algoLines = [
      { seq: 100, ts: 1000, pid: 4242, call_id: 55, type: "algo_anchor", op: "JSON.stringify", arg0: "[Object]", res: "{\"u\":\"alice\"}" },
      { seq: 101, ts: 1001, pid: 4242, call_id: 55, func_id: 7, pc: 12, type: "vm_dispatch", op: "SwitchOnSmiNoFeedback", selector: 14 },
      { seq: 102, ts: 1001, pid: 4242, call_id: 55, func_id: 7, pc: 15, type: "algo_op", cat: "arith", op: "AddSmi", lhs: 0, rhs: 1, res: 1 },
      { seq: 103, ts: 1001, pid: 4242, call_id: 55, func_id: 7, pc: 18, type: "vm_dispatch", op: "SwitchOnSmiNoFeedback", selector: 22 },
      { seq: 104, ts: 1002, pid: 4242, call_id: 55, func_id: 7, pc: 30, type: "algo_op", cat: "bitwise", op: "BitwiseXor", lhs: 123, rhs: 158, res: 229, lhs_hex: "0x7b", rhs_hex: "0x9e", res_hex: "0xe5" },
      { seq: 105, ts: 1002, pid: 4242, call_id: 55, func_id: 7, pc: 34, type: "algo_table", op: "GetKeyedProperty", obj_type: "TypedArray", obj_len: 256, key: 229, val: 171, val_hex: "0xab" },
      { seq: 106, ts: 1002, pid: 4242, call_id: 55, func_id: 7, pc: 40, type: "algo_op", cat: "bitwise", op: "Math.imul", lhs: 2654435761, rhs: 171, res: 123456, lhs_hex: "0x9e3779b1", rhs_hex: "0xab", res_hex: "0x1e240" },
      { seq: 112, ts: 1005, pid: 4242, origin_call_id: 55, type: "net_sink", method: "POST", url: "https://target.test/api/sign" },
    ];
    fs.writeFileSync(
      path.join(tr, "algo", "trace_algo_process_4242.jsonl"),
      algoLines.map((x) => JSON.stringify(x)).join("\n") + "\n",
    );

    // DOM trace: btoa boundary at seq 110
    const domLines = [
      { seq: 110, ts: 1004, pid: 4242, origin_call_id: 55, type: "call", interface: "Window", member: "btoa", args: ["raw"], value: "cmF3" },
      { seq: 111, ts: 1004, pid: 4242, origin_call_id: 55, type: "get", interface: "Navigator", member: "get userAgent", value: "UA" },
    ];
    fs.writeFileSync(path.join(tr, "run.jsonl"), domLines.map((x) => JSON.stringify(x)).join("\n") + "\n");

    // Wasm trace: exported call with pre/post linear memory snapshot at seq 108
    const wasmLines = [
      {
        seq: 108, ts: 1003, pid: 4242, origin_call_id: 55, type: "wasm_call",
        boundary: "js_to_wasm", func_index: 3, export_name: "seal_block",
        sig: "(i32,i32)->i32", args: [1024, 16], return_value: 1024, duration_us: 12,
        mem_snapshots: [
          { arg_index: 0, ptr: 1024, size: 4, pre_hex: "01020304", post_hex: "deadbeef", changed: true, diff_bytes: 4 },
        ],
      },
    ];
    fs.writeFileSync(
      path.join(tr, "wasm", "trace_wasm_process_4242.jsonl"),
      wasmLines.map((x) => JSON.stringify(x)).join("\n") + "\n",
    );

    // HTTP packet index referencing (originPid=4242, originCallId=55)
    fs.writeFileSync(
      path.join(tr, "http_packet", "index.jsonl"),
      JSON.stringify({
        requestId: "req-sign-1",
        method: "POST",
        url: "https://target.test/api/sign",
        status: 200,
        originPid: 4242,
        originCallId: 55,
        requestKind: "fetch_or_xhr",
        file: "req-sign-1.json",
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(tr, "http_packet", "req-sign-1.json"),
      JSON.stringify({
        url: "https://target.test/api/sign",
        method: "POST",
        status: 200,
        params: { postBytes: 4, postBodyBase64: "3q2+7w==", postSha256: "abcd" },
        responseBody: { text: "{\"ok\":true}", bytes: 11 },
      }),
    );

    // 1. get_summary includes algo channel
    const summ = (getSummary({ session_id: s.session_id, log: "all" }, mgr) as any).structuredContent;
    assert.equal(summ.logs.algo.lines, algoLines.length);

    // 2. Binary-only POST polish in get_request_detail(request_body="text")
    const det = (await getRequestDetail({ session_id: s.session_id, request_key: "req-sign-1", request_body: "text" }, mgr) as any).structuredContent;
    assert.equal(det.params.post_body_binary, true);
    assert.equal(det.params.post_returned_bytes, 0);
    assert.equal(det.params.post_text_truncated, false);

    // 3. slice_algo_trace via request_key in mode="anchors"
    const anch = (sliceAlgoTrace({ session_id: s.session_id, request_key: "req-sign-1", mode: "anchors", window: 500 }, mgr) as any).structuredContent;
    assert.equal(anch.resolved_sink.seq, 112);
    const anchOps = anch.events.map((e: any) => e.op || e.type);
    assert.deepEqual(anchOps, ["JSON.stringify", "wasm:seal_block", "Window.btoa", "net_sink"]);

    // 4. slice_algo_trace in mode="ops_and_io" with filter_vm_noise=true
    const ops = (sliceAlgoTrace({ session_id: s.session_id, request_key: "req-sign-1", mode: "ops_and_io", filter_vm_noise: true }, mgr) as any).structuredContent;
    assert.equal(ops.vm_noise_collapsed, 3); // SwitchOnSmiNoFeedback + adjacent AddSmi(1) + SwitchOnSmiNoFeedback
    const opsList = ops.events.map((e: any) => e.op || e.type);
    assert.deepEqual(opsList, ["JSON.stringify", "BitwiseXor", "GetKeyedProperty", "Math.imul", "wasm:seal_block", "Window.btoa", "net_sink"]);
    // Func name enrichment from dict.jsonl
    const xorEv = ops.events.find((e: any) => e.op === "BitwiseXor");
    assert.equal(xorEv.func.name, "rc4Encrypt");
    assert.equal(xorEv.res_hex, "0xe5");

    // 5. slice_algo_trace in mode="wasm_io"
    const wio = (sliceAlgoTrace({ session_id: s.session_id, sink_seq_id: 112, mode: "wasm_io" }, mgr) as any).structuredContent;
    assert.equal(wio.events.length, 1);
    assert.equal(wio.events[0].mem_snapshots[0].post_hex, "deadbeef");
    assert.equal(wio.events[0].mem_snapshots[0].changed, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
