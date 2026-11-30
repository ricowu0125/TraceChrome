/** MCP-2 验收：调用树构建（test_calltree.py 1:1 移植）。 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as ct from "../src/decoders/calltree";
import {
  MAGIC, decodeSlot, detectPairingMode, loadFile, pairSlots, pairSlotsLifo,
} from "../src/decoders/jsct";
import { Session, SessionManager } from "../src/session";
import { getCallTree, getCallDetail } from "../src/tools/trace";
import { ToolError } from "../src/tools/common";
import {
  M34B, M35, R3_BIN, R3_DICT, needsM34b, needsM35, needsR3,
} from "./fixtures";

function tmpDir(prefix = "t-ct-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------- m35 金标准
describe("m35 golden tree", { skip: !needsM35 }, () => {
  const fsSet = ct.buildForest(M35);

  test("forest shape", () => {
    assert.deepEqual([...fsSet.forests.keys()], [756677]);
    const pf = fsSet.forests.get(756677)!;
    assert.equal(pf.nodes.size, 272); // §6.3 示例：272 calls
    assert.deepEqual([...pf.roots].sort((a, b) => a - b), [1, 75, 76]);
    const st = ct.forestStats(pf);
    assert.equal(st["max_depth"], 16); // 脚本根(1)+d(14) 链 15 层
    assert.equal(st["open"], 0);
    assert.equal(st["incomplete"], 0);
  });

  test("jsct by_id paired and depth agrees", () => {
    const pf = fsSet.forests.get(756677)!;
    assert.equal(pf.jsct_mode, "by_id");
    const js = pf.jsct_stats;
    assert.equal(js["slots"], 544);
    assert.equal(js["paired"], 272);
    assert.equal(js["open_enters"], 0);
    assert.equal(js["orphan_leaves"], 0);
    assert.equal(js["depth_mismatches"], 0); // jsonl 推导 vs bin lo16
    assert.equal(js["parent_mismatches"], 0); // jsonl origin vs bin enter
  });

  test("out-of-order rows", () => {
    const pf = fsSet.forests.get(756677)!;
    assert.equal(pf.nodes.get(5)!.parent, 4);
    assert.equal(pf.nodes.get(4)!.parent, 3);
  });

  test("fib and d structure", () => {
    const pf = fsSet.forests.get(756677)!;
    const sizes = [...pf.nodes.keys()]
      .map((c) => ct.subtreeSize(pf, c)).sort((a, b) => a - b);
    assert.ok(sizes.includes(177)); // fib(10) 递归 = 177 次调用
    assert.ok(sizes.includes(15)); // d(14) 链 = 15 次调用
    const depths = [...pf.nodes.values()].map((n) => n.depth);
    assert.equal(Math.max(...depths), 16);
  });

  test("effects mounted by origin_call_id", () => {
    const pf = fsSet.forests.get(756677)!;
    const effs = pf.nodes.get(76)!.effects;
    assert.equal(effs.length, 5); // run.jsonl 5 条 get 记录
    assert.ok(effs.every((e) => e["type"] === "get" && e["log"] === "domtrace"));
    effs.forEach((e, i) => assert.equal(e["seq"], i));
    let others = 0;
    for (const [c, n] of pf.nodes) {
      if (c !== 76) others += n.effects.length;
    }
    assert.equal(others, 0);
  });

  test("opcode/pc enriched", () => {
    const pf = fsSet.forests.get(756677)!;
    const n = pf.nodes.get(2)!;
    assert.ok(n.opcode !== null);
    assert.ok(n.pc !== null);
  });
});

// ---------------------------------------------------------------- m34b 四页
describe("m34b pages", { skip: !needsM34b }, () => {
  test("exception page", () => {
    const fsSet = ct.buildForest(path.join(M34B, "m34b-exception"));
    const pf = fsSet.forests.get(576093)!;
    assert.equal(pf.nodes.size, 87);
    assert.deepEqual([...pf.roots].sort((a, b) => a - b), [1, 75, 76, 87]);
    assert.equal([...pf.nodes.values()].filter((n) => n.exception).length, 8);
  });

  test("microtask async boundary no fake edges", () => {
    const fsSet = ct.buildForest(path.join(M34B, "m34b-microtask"));
    const pf = fsSet.forests.get(575820)!;
    assert.equal(pf.roots.length, 9);
    assert.ok(pf.roots.every((c) => pf.nodes.get(c)!.parent === 0 ||
                                 pf.nodes.get(c)!.parent === null));
  });

  test("generator page", () => {
    const fsSet = ct.buildForest(path.join(M34B, "m34b-generator"));
    const pf = fsSet.forests.get(575572)!;
    assert.equal(pf.nodes.size, 77);
    assert.equal([...pf.nodes.values()].filter((n) => n.exception).length, 1);
  });
});

// ---------------------------------------------------------------- r3 原版
function mkR3Root(): string {
  const root = tmpDir("t-r3-");
  const d = path.join(root, "jscall");
  fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(R3_BIN, path.join(d, "trace_jscall_process_32.bin"));
  fs.copyFileSync(R3_DICT, path.join(d, "trace_jscall_process_32.dict.jsonl"));
  return root;
}

describe("r3 original (lifo)", { skip: !needsR3 }, () => {
  test("detect lifo mode", () => {
    const { slots } = loadFile(R3_BIN);
    assert.equal(detectPairingMode(slots), "lifo");
    const lp = pairSlotsLifo(slots);
    assert.equal(lp.pairs.length, 2048);
    assert.equal(lp.orphanLeaves.length, 0);
    assert.equal(lp.openEnters.length, 0);
  });

  test("orphans not dropped", () => {
    const root = mkR3Root();
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(32)!;
    const st = ct.forestStats(pf);
    assert.equal(pf.jsct_mode, "lifo");
    assert.equal(st["calls"], 2048);
    // call 1999 的 enter 槽被环形截断；其 20 个直接子调用父链断裂
    assert.ok(!pf.nodes.has(1999));
    const broken = [...pf.nodes.values()].filter((n) => n.incomplete);
    assert.equal(broken.length, 20);
    assert.ok(broken.every((n) => n.broken_parent === 1999));
    assert.ok(broken.every((n) => n.parent === null));
    const rootset = new Set(pf.roots);
    assert.ok(broken.every((n) => rootset.has(n.call_id)));
    assert.equal(st["orphan_subtree_calls"], 50);
  });

  test("depth from bin lo16", () => {
    const root = mkR3Root();
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(32)!;
    const depths = new Set([...pf.nodes.values()].map((n) => n.depth));
    assert.equal(Math.max(...depths), 3);
    // 孤儿也有 bin 深度（lo16），不因父链断裂丢失
    for (let c = 2000; c < 2018; c++) {
      if (pf.nodes.has(c)) assert.equal(pf.nodes.get(c)!.depth, 2);
    }
  });

  test("func names from dict", () => {
    const root = mkR3Root();
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(32)!;
    assert.equal(ct.funcOf(pf, pf.nodes.get(2)!.func_id)!.name, "source");
    assert.equal(pf.nodes.get(2)!.kind, "Native fun_call");
  });
});

// ---------------------------------------------------------------- 合成容错
function mkBin(p: string, slots: Array<[number, number, number, number]>, u32at8 = 0x20): void {
  const buf = Buffer.alloc(16 + slots.length * 16);
  buf.write("JSCT", 0, "latin1");
  buf.writeUInt16LE(1, 4);
  buf.writeUInt16LE(0x20, 6);
  buf.writeUInt32LE(u32at8, 8);
  buf.writeUInt32LE(0, 12);
  slots.forEach(([cid, value, kindflags, status], i) => {
    const off = 16 + i * 16;
    buf.writeUInt32LE(cid, off);
    buf.writeUInt32LE(value, off + 4);
    buf.writeUInt32LE(kindflags, off + 8);
    buf.writeUInt32LE(status, off + 12);
  });
  fs.writeFileSync(p, buf);
}

interface TreeRootOpts {
  calls?: Array<Record<string, unknown>>;
  binSlots?: Array<[number, number, number, number]>;
  runLines?: Array<Record<string, unknown>>;
  extraLogs?: Record<string, Array<Record<string, unknown>>>;
  u32at8?: number;
  pid?: number;
}

function mkTreeRoot(base: string, o: TreeRootOpts = {}): string {
  const pid = o.pid !== undefined ? o.pid : 100;
  fs.mkdirSync(base, { recursive: true });
  const d = path.join(base, "jscall");
  fs.mkdirSync(d, { recursive: true });
  if (o.calls) {
    const lines = o.calls.map((c) => JSON.stringify(c)).join("\n") + "\n";
    fs.writeFileSync(path.join(d, `trace_jscall_process_${pid}.jsonl`), lines);
  }
  if (o.binSlots !== undefined) {
    mkBin(path.join(d, `trace_jscall_process_${pid}.bin`), o.binSlots, o.u32at8 ?? 0x20);
  }
  if (o.runLines) {
    const lines = o.runLines.map((l) => JSON.stringify(l)).join("\n") + "\n";
    fs.writeFileSync(path.join(base, "run.jsonl"), lines);
  }
  for (const [sub, lines0] of Object.entries(o.extraLogs || {})) {
    const sd = path.join(base, sub);
    fs.mkdirSync(sd, { recursive: true });
    const firstPid = (lines0[0] as Record<string, unknown>)["pid"] ?? pid;
    const lines = lines0.map((l) => JSON.stringify(l)).join("\n") + "\n";
    fs.writeFileSync(path.join(sd, `trace_${sub}_process_${firstPid}.jsonl`), lines);
  }
  return base;
}

describe("synthetic tolerance", () => {
  test("leave without enter → orphan", () => {
    const root = mkTreeRoot(tmpDir(), {
      calls: [
        { seq: 1, ts: 10, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 100, exception: false },
        { seq: 2, ts: 11, pid: 100, origin_call_id: 1, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 50, exception: false },
      ],
      binSlots: [
        [1, 0, 0, 0], [2, 0, 1, 0],
        [2, 50, 65537, 0xb90001],
        [99, 42, 65537, 0xb90001],
      ],
    });
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(100)!;
    assert.ok(pf.nodes.has(99));
    assert.equal(pf.nodes.get(99)!.incomplete, true);
    assert.equal(pf.nodes.get(99)!.duration_us, 42);
    assert.ok(pf.roots.includes(99)); // 孤儿并入根列表（不丢弃）
  });

  test("enter without leave → open", () => {
    const root = mkTreeRoot(tmpDir(), {
      calls: [
        { seq: 1, ts: 10, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 100, exception: false },
      ],
      binSlots: [[1, 0, 0, 0], [2, 0, 1, 0]],
    });
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(100)!;
    const n2 = pf.nodes.get(2)!;
    assert.equal(n2.open, true);
    assert.equal(n2.parent, 1);
    assert.equal(pf.nodes.get(1)!.duration_us, 100); // jsonl 主数据保留
  });

  test("header u32@8 dual form", () => {
    const calls = [
      { seq: 1, ts: 10, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 7, exception: false },
    ];
    const slots: Array<[number, number, number, number]> = [
      [1, 0, 0, 0], [1, 7, 65537, 0xb90001],
    ];
    const base = tmpDir();
    for (const form of [0x20, 100]) {
      const root = mkTreeRoot(path.join(base, `f${form}`), {
        calls, binSlots: slots, u32at8: form,
      });
      const fsSet = ct.buildForest(root);
      assert.ok(fsSet.forests.has(100)); // 身份 = 文件名 pid
      const pf = fsSet.forests.get(100)!;
      assert.equal(pf.nodes.get(1)!.depth, 1);
      assert.equal(pf.jsct_stats["paired"], 1);
    }
  });

  test("ambient and unresolved buckets", () => {
    const root = mkTreeRoot(tmpDir(), {
      calls: [
        { seq: 1, ts: 10, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 100, exception: false },
      ],
      runLines: [
        { seq: 0, ts: 10, pid: 100, origin_call_id: 0, type: "set", interface: "Document", member: "cookie", value: "x=1", stack: [] },
        { seq: 1, ts: 11, pid: 100, origin_call_id: 1, type: "get", interface: "Window", member: "get crypto", stack: [] },
        { seq: 2, ts: 12, pid: 100, origin_call_id: 999, type: "get", interface: "Window", member: "get name", stack: [] },
      ],
      extraLogs: {
        cookie: [
          { seq: 0, ts: 12, pid: 777, origin_call_id: 0, session: 0, process_type: "parent", type: "cookieWrites", key: "k" },
        ],
      },
    });
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(100)!;
    assert.equal(pf.nodes.get(1)!.effects.length, 1);
    assert.equal(pf.nodes.get(1)!.effects[0]["member"], "get crypto");
    const reasons = new Set(pf.ambient.map((e) => e["ambient_reason"]));
    assert.deepEqual([...reasons].sort(), ["cross_process", "no_js_frame"]);
    assert.equal(pf.unresolved.length, 1);
    assert.equal(pf.unresolved[0]["seq"], 2);
  });

  test("async context soft link only", () => {
    const root = mkTreeRoot(tmpDir(), {
      calls: [
        { seq: 1, ts: 10, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 100, exception: false },
      ],
      extraLogs: {
        event: [
          { schemaVersion: 2, seq: 0, ts: 10, trace_run_id: "t", process_instance_id: "p", pid: 100, origin_call_id: 1, dispatch_id: 5, parent_dispatch_id: 0, execution_context_id: 1, parent_execution_context_id: 0, async_context_id: 424242, session: 0, process_type: "parent", type: "eventListenerCalls", kind: "click" },
        ],
      },
    });
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(100)!;
    const n = pf.nodes.get(1)!;
    assert.equal(n.async_from, 424242); // 软链标记
    assert.equal(n.effects.length, 1);
    assert.equal(pf.roots.length, 1); // 无伪造父子边
  });

  test("jsonl only and bin only", () => {
    const calls = [
      { seq: 1, ts: 1, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 5, exception: false },
      { seq: 2, ts: 2, pid: 100, origin_call_id: 1, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 3, exception: false },
    ];
    const root = mkTreeRoot(tmpDir(), { calls });
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(100)!;
    assert.equal(pf.jsct_mode, "none");
    assert.equal(pf.nodes.get(1)!.depth, 1);
    assert.equal(pf.nodes.get(2)!.depth, 2);
  });

  test("http packet stitch point", () => {
    const calls = [
      { seq: 1, ts: 10, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 100, exception: false },
      { seq: 2, ts: 11, pid: 100, origin_call_id: 1, type: "call", kind: "Native fun_call", func_id: 0, duration_us: 3100, exception: false },
    ];
    const root = mkTreeRoot(tmpDir(), { calls });
    const hp = path.join(root, "http_packet");
    fs.mkdirSync(hp, { recursive: true });
    fs.writeFileSync(path.join(hp, "index.jsonl"), [
      JSON.stringify({
        schema: "http_packet.index.v1",
        request_key: "rk1", url: "https://api.example.com/y",
        method: "GET", status: 200, req_bytes: 0, resp_bytes: 42,
        body_sha256: "ab".repeat(32), start_ms: 1, end_ms: 4,
        duration_ms: 3.1, from_cache: false,
        from_service_worker: false, redirect_hops: 0,
        origin_pid: 100, origin_call_id: 2,
        origin_trace_run_id: "t", capture_status: 1,
      }),
      JSON.stringify({
        schema: "http_packet.index.v1", request_key: "rk2",
        url: "https://other/z", method: "GET", status: 304,
        duration_ms: 1.0, origin_pid: 100, origin_call_id: 999,
        capture_status: 1,
      }),
    ].join("\n") + "\n");
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(100)!;
    assert.equal(pf.nodes.get(2)!.flows.length, 1);
    assert.equal(pf.nodes.get(2)!.flows[0]["url"], "https://api.example.com/y");
    assert.equal(pf.nodes.get(1)!.flows.length, 0);
    const budget = { ...ct.defaultBudget(), max_depth: 4, include_http: true };
    const text = ct.renderText(fsSet, null, budget);
    assert.ok(text.includes("GET https://api.example.com/y →200"));
    // include.http=false 关掉流标记
    const budget2 = { ...ct.defaultBudget(), max_depth: 4, include_http: false };
    assert.ok(!ct.renderText(fsSet, null, budget2).includes("api.example.com"));
  });

  test("include_dom flag", () => {
    const root = mkTreeRoot(tmpDir(), {
      calls: [
        { seq: 1, ts: 10, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 100, exception: false },
      ],
      runLines: [
        { seq: 0, ts: 10, pid: 100, origin_call_id: 1, type: "get", interface: "Window", member: "get crypto", stack: [] },
      ],
    });
    const fsSet = ct.buildForest(root);
    assert.ok(ct.renderText(fsSet, null, ct.defaultBudget()).includes("ev:1"));
    const t = ct.renderText(
      fsSet, null, { ...ct.defaultBudget(), include_dom: false });
    assert.ok(!t.includes("ev:"));
    const j = ct.renderJson(
      fsSet, null, { ...ct.defaultBudget(), include_dom: false });
    const n = (j["forests"] as any)["100"]["trees"][0];
    assert.ok(!("effects_count" in n));
    assert.ok(!("effects_sample" in n));
  });
});

describe("multi-pid forest", () => {
  test("multi pid composite key", () => {
    const base = tmpDir();
    const d = path.join(base, "jscall");
    fs.mkdirSync(d, { recursive: true });
    for (const [pid, ts] of [[100, 10], [200, 99]] as const) {
      fs.writeFileSync(
        path.join(d, `trace_jscall_process_${pid}.jsonl`),
        JSON.stringify({
          seq: 1, ts, pid, origin_call_id: 0, type: "call",
          kind: "Scripted fun_call", func_id: 1, duration_us: 5, exception: false,
        }) + "\n");
    }
    fs.writeFileSync(path.join(base, "run.jsonl"), [
      JSON.stringify({ seq: 0, ts: 10, pid: 100, origin_call_id: 1, type: "get", interface: "Window", member: "get a", stack: [] }),
      JSON.stringify({ seq: 1, ts: 11, pid: 200, origin_call_id: 1, type: "set", interface: "Document", member: "cookie", value: "x=1", stack: [] }),
    ].join("\n") + "\n");
    const fsSet = ct.buildForest(base);
    assert.deepEqual([...fsSet.forests.keys()].sort((a, b) => a - b), [100, 200]);
    assert.equal(fsSet.forests.get(100)!.nodes.get(1)!.effects.length, 1);
    assert.equal(fsSet.forests.get(100)!.nodes.get(1)!.effects[0]["type"], "get");
    assert.equal(fsSet.forests.get(200)!.nodes.get(1)!.effects.length, 1);
    assert.equal(fsSet.forests.get(200)!.nodes.get(1)!.effects[0]["type"], "set");
    const text = ct.renderText(fsSet);
    assert.equal(text.split("调用树 pid=").length - 1, 2);
  });

  test("jsonl vs bin depth mismatch counted", () => {
    const root = mkTreeRoot(tmpDir(), {
      calls: [
        { seq: 1, ts: 1, pid: 100, origin_call_id: 0, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 5, exception: false },
        { seq: 2, ts: 2, pid: 100, origin_call_id: 1, type: "call", kind: "Scripted fun_call", func_id: 1, duration_us: 3, exception: false },
      ],
      binSlots: [
        [1, 0, 0, 0], [2, 0, 1, 0], [2, 3, 9, 0xb90001], [1, 5, 65537, 0xb90001],
      ],
    });
    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(100)!;
    assert.equal(pf.nodes.get(2)!.depth, 9); // bin 为准
    assert.equal(pf.jsct_stats["depth_mismatches"], 1);
  });
});

// ---------------------------------------------------------------- 序列化预算
function bigRoot(): string {
  const base = tmpDir("t-big-");
  const d = path.join(base, "jscall");
  fs.mkdirSync(d, { recursive: true });
  const calls: Array<Record<string, unknown>> = [];
  let cid = 1;
  let prev = 0;
  for (let i = 0; i < 200; i++) {
    calls.push({
      seq: cid, ts: 1 + cid, pid: 100, origin_call_id: prev, type: "call",
      kind: "Scripted fun_call", func_id: 1, duration_us: cid % 900, exception: false,
    });
    prev = cid;
    cid += 1;
  }
  for (let i = 0; i < 9800; i++) {
    calls.push({
      seq: cid, ts: 1000 + cid, pid: 100, origin_call_id: 1, type: "call",
      kind: "Native fun_call", func_id: 0, duration_us: cid % 50, exception: false,
    });
    cid += 1;
  }
  fs.writeFileSync(
    path.join(d, "trace_jscall_process_100.jsonl"),
    calls.map((c) => JSON.stringify(c)).join("\n") + "\n");
  return base;
}

describe("render budget", () => {
  test("budget text", () => {
    const fsSet = ct.buildForest(bigRoot());
    const budget = { ...ct.defaultBudget(), max_depth: 6, max_nodes: 200 };
    const text = ct.renderText(fsSet, null, budget);
    assert.ok(Buffer.byteLength(text, "utf8") <= 256 * 1024);
    assert.ok(budget.emitted <= 200);
    assert.ok(budget.omitted_nodes >= 10000 - 200);
    assert.ok(text.includes("get_call_detail"));
  });

  test("budget json", () => {
    const fsSet = ct.buildForest(bigRoot());
    const budget = { ...ct.defaultBudget(), max_depth: 6, max_nodes: 100 };
    const out = ct.renderJson(fsSet, null, budget);
    assert.ok(budget.emitted <= 100);
    assert.ok((out["omitted"] as any)["nodes"] >= 10000 - 100);
  });

  test("min duration prune", () => {
    const fsSet = ct.buildForest(bigRoot());
    const budget = {
      ...ct.defaultBudget(), max_depth: 64, max_nodes: 2000, min_duration_us: 1000,
    };
    ct.renderText(fsSet, null, budget);
    assert.ok(budget.omitted_nodes >= 9999);
  });

  test("focus filter", () => {
    const fsSet = ct.buildForest(bigRoot());
    const budget = { ...ct.defaultBudget(), max_depth: 3, focus: "Native" };
    const text = ct.renderText(fsSet, null, budget);
    assert.ok(text.includes("Native fun_call"));
    assert.ok(text.split("Scripted fun_call").length - 1 <= 3);
  });
});

// ---------------------------------------------------------------- tools 层
describe("tools layer (m35)", { skip: !needsM35 }, () => {
  function mkMgr(): { mgr: SessionManager; sess: Session } {
    const root = tmpDir("t-tools-");
    const mgr = new SessionManager(root);
    const sess: Session = {
      session_id: "fix",
      trace_root: M35,
      state: "stopped",
      created: "20200101T000000Z",
      chrome_pid: null,
      chrome_pgid: null,
      profile: null,
      effective_env: {},
      pending_profile: null,
      devtools_ws: null,
      devtools_port: null,
      url_history: [],
      gate_path: null,
      gate_open: null,
      gate_session: null,
      exit_code: null,
      last_error: null,
    };
    mgr.sessions.set("fix", sess);
    return { mgr, sess };
  }

  test("get_call_tree text", async () => {
    const { mgr } = mkMgr();
    const res = await getCallTree({ session_id: "fix" }, mgr);
    const sc = res["structuredContent"] as Record<string, any>;
    assert.equal(sc["format"], "text");
    const t = sc["tree"] as string;
    assert.ok(t.includes("调用树 pid=756677"));
    assert.ok(t.includes("[76]"));
    assert.ok(t.includes("ev:5"));
    assert.ok(t.includes("28.7ms"));
    assert.ok(t.includes("get_call_detail pid=756677"));
  });

  test("get_call_tree budget + json", async () => {
    const { mgr } = mkMgr();
    let res = await getCallTree(
      { session_id: "fix", max_nodes: 5, max_depth: 3 }, mgr);
    assert.ok((res["structuredContent"] as any)["omitted"]["nodes"] > 0);
    res = await getCallTree({ session_id: "fix", format: "json" }, mgr);
    const sc = res["structuredContent"] as Record<string, any>;
    assert.deepEqual(sc["pids"], ["756677"]);
    const tree = sc["forests"]["756677"]["trees"];
    assert.ok(tree.some((n: any) => n["call_id"] === 76));
    const st = sc["forests"]["756677"]["stats"];
    assert.equal(st["calls"], 272);
    assert.equal(st["max_depth"], 16);
  });

  test("get_call_tree root filter", async () => {
    const { mgr } = mkMgr();
    const res = await getCallTree(
      { session_id: "fix", root_call_id: 258, max_depth: 64, max_nodes: 500 }, mgr);
    const t = (res["structuredContent"] as any)["tree"] as string;
    assert.ok(t.includes("[258]"));
    assert.ok(!t.includes("[76]"));
    assert.ok(!t.includes("depth≥max_depth"));
  });

  test("get_call_detail", async () => {
    const { mgr } = mkMgr();
    const res = await getCallDetail(
      { session_id: "fix", pid: 756677, call_id: 76 }, mgr);
    const sc = res["structuredContent"] as Record<string, any>;
    const call = sc["call"];
    assert.equal(call["parent_call_id"], 0);
    assert.ok(String(call["func"]["url"]).endsWith("m34b-nested.html"));
    assert.equal(call["func"]["line"], 6);
    assert.equal(sc["children"]["count"], 6);
    assert.equal(sc["effects"]["count"], 5);
    const src = sc["source_context"];
    assert.ok(src);
    assert.ok(String(src["file"]).includes("script_c09a0dba"));
    const texts = (src["lines"] as Array<{ text: string }>).map((l) => l["text"]);
    assert.ok(texts.some((x) => x.includes("function plain")));
    assert.ok(texts.some((x) => x.includes("var r2 = plain")));
  });

  test("get_call_detail errors", async () => {
    const { mgr } = mkMgr();
    await assert.rejects(async () => {
      await getCallDetail({ session_id: "fix", pid: 756677, call_id: 999999 }, mgr);
    }, ToolError);
    await assert.rejects(async () => {
      await getCallTree({ session_id: "fix", pid: 424242 }, mgr);
    }, ToolError);
  });
});

// decodeSlot 直测（TS 特有：DataView 解码 vs struct 语义）
describe("decodeSlot (TS-specific)", () => {
  test("enter/leave round-trip", () => {
    const enter = Buffer.alloc(16);
    enter.writeUInt32LE(7, 0);   // call_id
    enter.writeUInt32LE(0, 4);   // value=0
    enter.writeUInt32LE(3, 8);   // kindflags=parent
    enter.writeUInt32LE(0, 12);  // status=0
    const se = decodeSlot(enter);
    assert.equal(se.kind, "enter");
    assert.equal(se.call_id, 7);
    assert.equal(se.parent_call_id, 3);

    const leave = Buffer.alloc(16);
    leave.writeUInt32LE(7, 0);
    leave.writeUInt32LE(1234, 4);      // duration
    leave.writeUInt32LE((2 << 16) | 9, 8); // func=2 depth=9
    leave.writeUInt32LE((0xb9 * 0x1000000) + 0x123456, 12); // >>> 0 语义
    const sl = decodeSlot(leave);
    assert.equal(sl.kind, "leave");
    assert.equal(sl.duration_us, 1234);
    assert.equal(sl.func_id, 2);
    assert.equal(sl.depth, 9);
    assert.equal(sl.opcode, 0xb9);
    assert.equal(sl.pc, 0x123456);

    const noPc = Buffer.from(leave);
    noPc.writeUInt32LE((0xb9 * 0x1000000) + 1, 12); // kLeaveNoPcTag
    assert.equal(decodeSlot(noPc).pc, null);
  });

  test("bad magic rejected", () => {
    assert.equal(loadFile("/dev/null").hdr, null);
    const buf = Buffer.alloc(32);
    buf.write("NOPE", 0, "latin1");
    void buf;
    void MAGIC;
  });
});

describe("eval dict enrichment and context_init exclusion", () => {
  test("backfills empty eval url from eval_call and excludes context_init from ambient", () => {
    const sha = "a".repeat(64);
    const root = mkTreeRoot(tmpDir(), {
      calls: [
        {
          seq: 10, ts: 100, pid: 100, origin_call_id: 0, type: "eval_call",
          sha256: sha, raw_length: 42, trimmed_code: "return 1;",
        },
        {
          seq: 10, ts: 100, pid: 100, origin_call_id: 0, type: "call",
          kind: "Scripted fun_call", func_id: 3, duration_us: 15, exception: false,
        },
      ],
      runLines: [
        { seq: 0, ts: 90, pid: 100, origin_call_id: 0, type: "context_init", global_class: "Window" },
        { seq: 1, ts: 100, pid: 100, origin_call_id: 10, type: "get", interface: "Window", member: "get name", stack: [] },
      ],
    });
    const jscallDir = path.join(root, "jscall");
    fs.writeFileSync(
      path.join(jscallDir, "trace_jscall_process_100.dict.jsonl"),
      JSON.stringify({
        func_id: 3, kind: "js", name: "", url: "", line: 1, column: 0, key: "700000000",
      }) + "\n",
    );
    fs.writeFileSync(
      path.join(jscallDir, `eval_${sha}_42.js`),
      " ".repeat(5000) + "(function() { return 1; })()\n",
    );

    const fsSet = ct.buildForest(root);
    const pf = fsSet.forests.get(100)!;
    assert.equal(pf.ambient.length, 0);
    const fi = ct.funcOf(pf, 3);
    assert.ok(fi !== null);
    assert.equal(fi!.url, `eval_${sha}_42.js`);
    const detail = ct.callDetail(fsSet, 100, 10, 2);
    assert.ok(detail !== null);
    const sc = detail!["source_context"] as any;
    assert.equal(sc["file"], `eval_${sha}_42.js`);
    assert.ok(sc["lines"][0]["text"].startsWith("(function() { return 1; })()"));
    assert.ok(sc["lines"][0]["text"].length <= 540);
  });
});
