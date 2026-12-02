/** 调用树聚合 + 序列化（设计文档 §6，MCP-2 主菜）——Python 版 1:1 移植。
 *
 * 容错（§6.2）：fun_call 行乱序按 id 入表；JSCT 双格式（by_id / LIFO）自动判别；
 * enter 无 leave → open；leave 无 enter / 父链断裂 → incomplete（孤儿并入根列表）；
 * 头 u32@8 双形态 → 身份取文件名 pid；origin_call_id=0/跨进程 → ambient 桶；
 * 异步边界（async_context_id）只建软链标记。
 *
 * 文本树渲染必须与 Python 版逐字节一致（对拍验收）——格式串全部照抄。
 */
import * as fs from "fs";
import * as path from "path";
import { FuncDict, FuncInfo, findScriptFile, funcInfoToDict } from "./dict";
import {
  Slot, loadFile, pairSlots, pairSlotsLifo, detectPairingMode,
} from "./jsct";
import { loadSchedulerIndex, inferScheduledBy } from "./context";
import { Tailer, collectLogFiles, pidFromFilename, globSync } from "../tailer";

export const EFFECT_LOGS = ["domtrace", "cookie", "storage", "event", "wasm"] as const;

type Rec = Record<string, unknown>;

// ---------------------------------------------------------------- 数据模型
export interface CallNode {
  pid: number;
  call_id: number;
  parent: number | null; // 父 call_id（null=未知——截断/leave 无 enter）
  depth: number; // lo16 为准；无 bin 时由父链推导
  kind: string; // 五标签（jsonl kind）
  func_id: number; // 0 = native callee（无 dict 登记）
  ts_ms: number;
  duration_us: number;
  exception: boolean;
  opcode: number | null; // leave 槽 status>>24
  pc: number | null; // leave 槽 status&0xffffff；null=noPc 标记
  children: number[]; // 按 (ts, order) 排序
  effects: Rec[]; // (log, seq, type) 摘要
  flows: Rec[]; // MCP-3 http 流
  open: boolean; // enter 无 leave（进程被杀）
  incomplete: boolean; // 父链断裂 / leave 无 enter（截断孤儿）
  broken_parent: number | null; // 父链断裂时保留原父引用（诊断）
  async_from: number | null; // 异步边界软链（不伪造父子边）
  args_preview?: string; // 若开启 detail 捕获 args，记录摘要供分支前回溯
  source: "jsonl" | "jsct" | "jsonl+jsct";
  _order: number; // 稳定排序键（jsonl 行序 / bin 槽序）
}

function newNode(init: Partial<CallNode> & { pid: number; call_id: number }): CallNode {
  return {
    parent: null,
    depth: 1,
    kind: "",
    func_id: 0,
    ts_ms: 0,
    duration_us: 0,
    exception: false,
    opcode: null,
    pc: null,
    children: [],
    effects: [],
    flows: [],
    open: false,
    incomplete: false,
    broken_parent: null,
    async_from: null,
    source: "jsonl",
    _order: 0,
    ...init,
  };
}

export function nodeToDict(n: CallNode, func?: FuncInfo | null): Rec {
  const out: Rec = {
    call_id: n.call_id,
    parent_call_id: n.parent !== null ? n.parent : 0,
    depth: n.depth,
    kind: n.kind,
    func_id: n.func_id,
    ts_ms: n.ts_ms,
    duration_us: n.duration_us,
    exception: n.exception,
  };
  if (n.opcode !== null || n.pc !== null) {
    out["opcode"] = n.opcode;
    out["pc"] = n.pc;
  }
  if (n.open) out["open"] = true;
  if (n.incomplete) {
    out["incomplete"] = true;
    if (n.broken_parent !== null) out["broken_parent"] = n.broken_parent;
  }
  if (n.async_from !== null) out["async_from"] = n.async_from;
  if (n.effects.length > 0) {
    out["effects_count"] = n.effects.length;
    out["effects_sample"] = n.effects[0];
  }
  if (n.flows.length > 0) out["flows_count"] = n.flows.length;
  if (func !== null && func !== undefined) {
    out["func"] = funcInfoToDict(func);
  }
  return out;
}

export interface PidForest {
  pid: number;
  nodes: Map<number, CallNode>;
  roots: number[];
  jsct_mode: "by_id" | "lifo" | "none";
  jsct_stats: Rec;
  ambient: Rec[]; // origin=0 / 跨进程
  unresolved: Rec[]; // origin≠0 但节点缺失
  dict_path: string | null;
  jscall_dir: string | null;
  _func_dict: FuncDict | null;
}

function newPidForest(pid: number, jscallDir: string | null): PidForest {
  return {
    pid,
    nodes: new Map(),
    roots: [],
    jsct_mode: "none",
    jsct_stats: {},
    ambient: [],
    unresolved: [],
    dict_path: null,
    jscall_dir: jscallDir,
    _func_dict: null,
  };
}

export function forestStats(pf: PidForest): Rec {
  let maxDepth = 0;
  let exceptions = 0;
  let openN = 0;
  let incN = 0;
  let minTs = Infinity;
  let maxTs = -Infinity;
  let orphanSubtree = 0;
  for (const v of pf.nodes.values()) {
    if (v.depth > maxDepth) maxDepth = v.depth;
    if (v.exception) exceptions++;
    if (v.open) openN++;
    if (v.incomplete) {
      incN++;
      if (v.parent === null) orphanSubtree += subtreeSize(pf, v.call_id);
    }
    if (v.ts_ms > 0) {
      if (v.ts_ms < minTs) minTs = v.ts_ms;
      if (v.ts_ms > maxTs) maxTs = v.ts_ms;
    }
  }
  return {
    calls: pf.nodes.size,
    roots: pf.roots.length,
    max_depth: maxDepth,
    exceptions,
    open: openN,
    incomplete: incN,
    orphan_subtree_calls: orphanSubtree,
    ts_range: minTs <= maxTs ? [minTs, maxTs] : null,
    jsct: { ...pf.jsct_stats, mode: pf.jsct_mode },
  };
}

export function subtreeSize(pf: PidForest, cid: number): number {
  if (!pf.nodes.has(cid)) return 0;
  let total = 0;
  const stack = [cid];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const n = pf.nodes.get(cur);
    if (!n) continue;
    total++;
    for (let i = 0; i < n.children.length; i++) {
      stack.push(n.children[i]);
    }
  }
  return total;
}

export function funcOf(pf: PidForest, funcId: number): FuncInfo | null {
  if (!pf._func_dict || funcId === 0) return null;
  return pf._func_dict.get(funcId);
}

export interface ForestSet {
  traceRoot: string;
  forests: Map<number, PidForest>;
}

// ---------------------------------------------------------------- 构建
const MAX_JSONL_READ_BYTES = 256 * 1024 * 1024; // 256 MiB 单文件直读上限（防 OOM）

function readJsonl(p: string): Rec[] {
  try {
    const st = fs.statSync(p);
    if (st.size > MAX_JSONL_READ_BYTES) {
      const t = new Tailer(p);
      return t
        .readRecords({ maxBytes: MAX_JSONL_READ_BYTES })
        .filter(recordValid0)
        .map((r) => r.record!);
    }
  } catch {
    return [];
  }
  const t = new Tailer(p);
  return t.readRecords().filter(recordValid0).map((r) => r.record!);
}
function recordValid0(r: { record: Rec | null }): boolean {
  return r.record !== null;
}

const _forestCache = new Map<string, { sig: string; fsSet: ForestSet }>();

function forestSignature(traceRoot: string): string {
  const files: string[] = [];
  const runPath = path.join(traceRoot, "run.jsonl");
  if (fs.existsSync(runPath)) files.push(runPath);
  for (const mod of ["jscall", "cookie", "storage", "event", "wasm"]) {
    files.push(...collectLogFiles(traceRoot, mod));
  }
  const jscallDir = path.join(traceRoot, "jscall");
  if (fs.existsSync(jscallDir)) {
    files.push(...globSync(path.join(jscallDir, "*.bin")));
    files.push(...globSync(path.join(jscallDir, "*.dict.jsonl")));
  }
  const idx = path.join(traceRoot, "http_packet", "index.jsonl");
  if (fs.existsSync(idx)) files.push(idx);
  const parts: string[] = [];
  for (const p of files) {
    try {
      const st = fs.statSync(p);
      parts.push(`${p}:${st.ino}:${st.size}:${st.mtimeMs}`);
    } catch {
      parts.push(`${p}:missing`);
    }
  }
  return parts.join("|");
}

export function buildForest(traceRoot: string): ForestSet {
  const sig = forestSignature(traceRoot);
  const cached = _forestCache.get(traceRoot);
  if (cached && cached.sig === sig) {
    return cached.fsSet;
  }
  const forests = new Map<number, PidForest>();
  const jscallDir = path.join(traceRoot, "jscall");
  for (const p of collectLogFiles(traceRoot, "jscall")) {
    const pid = pidFromFilename(p, "jscall");
    if (pid === null) continue;
    const pf = newPidForest(pid, jscallDir);
    const binPath = p.slice(0, -".jsonl".length) + ".bin";
    const dictPath = p.slice(0, -".jsonl".length) + ".dict.jsonl";
    pf.dict_path = fs.existsSync(dictPath) ? dictPath : null;
    if (pf.dict_path) pf._func_dict = new FuncDict(pf.dict_path);
    buildPid(pf, p, binPath);
    forests.set(pid, pf);
  }
  // 独立 bin（有 bin 无 jsonl——原版 wine 形态，r3）
  if (fs.existsSync(jscallDir) && fs.statSync(jscallDir).isDirectory()) {
    for (const p of globSync(path.join(jscallDir, "*.bin")).sort()) {
      const base = path.basename(p).slice(0, -".bin".length);
      const jsonlPath = path.join(jscallDir, base + ".jsonl");
      if (fs.existsSync(jsonlPath)) continue;
      const pid = pidFromFilename(jsonlPath, "jscall");
      if (pid === null || forests.has(pid)) continue;
      const pf = newPidForest(pid, jscallDir);
      const dictPath = path.join(jscallDir, base + ".dict.jsonl");
      pf.dict_path = fs.existsSync(dictPath) ? dictPath : null;
      if (pf.dict_path) pf._func_dict = new FuncDict(dictPath);
      buildPid(pf, null, p);
      forests.set(pid, pf);
    }
  }
  const fs2: ForestSet = { traceRoot, forests };
  mountEffects(fs2);
  mountFlows(fs2);
  if (_forestCache.size > 16) {
    const oldest = _forestCache.keys().next().value;
    if (oldest) _forestCache.delete(oldest);
  }
  _forestCache.set(traceRoot, { sig, fsSet: fs2 });
  return fs2;
}

function toInt(v: unknown, dflt = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v !== "" && /^-?\d+$/.test(v)) return parseInt(v, 10);
  return dflt;
}

function buildPid(pf: PidForest, jsonlPath: string | null, binPath: string): void {
  const nodes = pf.nodes;

  // ---- 1. jsonl fun_call 行（主数据，乱序容错）----
  let order = 0;
  const aggByFunc = new Map<string, { calls: number; dropped: number }>();
  let overflowDropped = 0;
  if (jsonlPath && fs.existsSync(jsonlPath)) {
    for (const rec of readJsonl(jsonlPath)) {
      if (rec["type"] === "call_aggregate") {
        const key = `${toInt(rec["func_id"])}:${String(rec["kind"] ?? "")}`;
        const calls = toInt(rec["calls"]);
        const dropped = toInt(rec["dropped_detail"]);
        const prev = aggByFunc.get(key);
        if (!prev || calls >= prev.calls) {
          aggByFunc.set(key, { calls, dropped });
        }
        continue;
      }
      if (rec["type"] === "jscall_overflow") {
        overflowDropped += toInt(rec["dropped"]);
        continue;
      }
      if (rec["type"] !== "call") continue;
      const cid = rec["seq"];
      if (typeof cid !== "number") continue;
      let n = nodes.get(cid);
      if (n === undefined) {
        n = newNode({ pid: pf.pid, call_id: cid, source: "jsonl" });
        nodes.set(cid, n);
      }
      const origin = rec["origin_call_id"];
      n.parent = typeof origin === "number" && origin !== 0 ? origin : (origin ? toInt(origin) : null) || null;
      n.kind = String(rec["kind"] ?? "");
      n.func_id = toInt(rec["func_id"]);
      n.ts_ms = toInt(rec["ts"]);
      n.duration_us = toInt(rec["duration_us"]);
      n.exception = !!rec["exception"];
      if (rec["args"] !== undefined) {
        const s = typeof rec["args"] === "string" ? rec["args"] : JSON.stringify(rec["args"]);
        n.args_preview = s.length > 160 ? s.slice(0, 160) + "…" : s;
      }
      n._order = order;
      order += 1;
    }
  }

  // ---- 2. JSCT bin（交叉验证 + 增强）----
  const binDepth = new Map<number, number>();
  if (fs.existsSync(binPath)) {
    const { slots } = loadFile(binPath);
    const mode = detectPairingMode(slots);
    pf.jsct_mode = mode;
    let pairs: Array<[Slot, Slot]> = [];
    let orphanLeaves: Slot[] = [];
    let openEnters: Slot[] = [];
    if (mode === "by_id") {
      const pr = pairSlots(slots);
      pairs = [...pr.paired.values()];
      orphanLeaves = [...pr.orphanLeaves.values()];
      openEnters = [...pr.openEnters.values()];
    } else {
      const lp = pairSlotsLifo(slots);
      pairs = lp.pairs;
      orphanLeaves = lp.orphanLeaves;
      openEnters = lp.openEnters;
    }

    let parentMismatch = 0;
    let depthMismatch = 0;
    for (const [e, l] of pairs) {
      const cid = e.call_id;
      let n = nodes.get(cid);
      if (n === undefined) {
        n = newNode({ pid: pf.pid, call_id: cid, source: "jsct", _order: e.call_id });
        nodes.set(cid, n);
      } else if (n.source === "jsonl") {
        n.source = "jsonl+jsct";
      }
      const binParent = e.parent_call_id || null;
      if (n.source === "jsonl+jsct") {
        if (n.parent !== binParent) parentMismatch++;
      } else {
        n.parent = binParent; // bin-only 节点
      }
      if (n.source === "jsct" && l.duration_us !== null) {
        n.duration_us = l.duration_us;
      }
      if (mode === "lifo") {
        // 原版：leave[0]=func_id
        if (l.call_id) n.func_id = l.call_id;
        if (!n.kind) {
          const fi = funcOf(pf, n.func_id);
          n.kind = fi && fi.kind === "native" ? "Native fun_call" : "Scripted fun_call";
        }
      } else {
        // 重建版：hi16=func_id（jsonl 已有则以 jsonl 为准）
        if (!n.func_id && l.func_id) n.func_id = l.func_id;
      }
      n.opcode = l.opcode;
      n.pc = l.pc;
      if (l.depth !== null && l.depth > 0) binDepth.set(cid, l.depth);
    }
    // enter 无 leave（进程被杀）→ open
    for (const e of openEnters) {
      const n = nodes.get(e.call_id);
      if (n === undefined) {
        nodes.set(e.call_id, newNode({
          pid: pf.pid, call_id: e.call_id, source: "jsct",
          kind: "Scripted fun_call",
          parent: e.parent_call_id || null, open: true, _order: e.call_id,
        }));
      } else {
        n.open = true;
        if (!n.kind) n.kind = n.func_id ? "Scripted fun_call" : "Native fun_call";
        if (n.parent === null) n.parent = e.parent_call_id || null;
      }
    }
    // leave 无 enter（enter 流截断，r3 50 例形态）→ 孤儿节点不丢弃
    for (const l of orphanLeaves) {
      if (mode === "by_id") {
        const cid = l.call_id;
        let n = nodes.get(cid);
        if (n === undefined) {
          n = newNode({ pid: pf.pid, call_id: cid, source: "jsct", incomplete: true, _order: cid });
          nodes.set(cid, n);
        } else {
          n.incomplete = true;
        }
        if (l.duration_us !== null) n.duration_us = l.duration_us;
        if (l.depth) n.depth = l.depth;
        if (!n.func_id && l.func_id) n.func_id = l.func_id;
        if (!n.kind) {
          const fi = funcOf(pf, n.func_id);
          n.kind = fi && fi.kind === "native"
            ? "Native fun_call"
            : n.func_id ? "Scripted fun_call" : "Native fun_call";
        }
      } else {
        // 原版 leave 无 call_id：合成负 id 孤儿（不与真 call_id 撞号）
        const oid = -(nodes.size + 1);
        const n = newNode({
          pid: pf.pid, call_id: oid, source: "jsct", incomplete: true,
          duration_us: l.duration_us || 0, depth: l.depth || 1,
          func_id: l.call_id || 0, opcode: l.opcode, pc: l.pc, _order: oid,
        });
        const fi = funcOf(pf, n.func_id);
        n.kind = fi && fi.kind === "native" ? "Native fun_call" : "Scripted fun_call";
        nodes.set(oid, n);
      }
    }
    // depth：bin lo16 为准，与 jsonl 父链推导不一致以 bin 为准并计数上报
    for (const [cid, d] of binDepth) {
      const n = nodes.get(cid);
      if (n === undefined) continue;
      const derived = derivedDepth(nodes, cid);
      if (derived !== null && derived !== d) depthMismatch++;
      n.depth = d;
    }
    const aggBuckets = aggByFunc.size;
    let aggCalls = 0;
    let aggDropped = 0;
    for (const v of aggByFunc.values()) {
      aggCalls += v.calls;
      aggDropped += v.dropped;
    }
    pf.jsct_stats = {
      slots: slots.length,
      paired: pairs.length,
      open_enters: openEnters.length,
      orphan_leaves: orphanLeaves.length,
      parent_mismatches: parentMismatch,
      depth_mismatches: depthMismatch,
      ...(aggBuckets > 0
        ? {
            aggregated_buckets: aggBuckets,
            aggregated_calls: aggCalls,
            aggregated_dropped_detail: aggDropped,
          }
        : {}),
      ...(overflowDropped > 0 ? { overflow_dropped: overflowDropped } : {}),
    };
  } else if (aggByFunc.size > 0 || overflowDropped > 0) {
    const aggBuckets = aggByFunc.size;
    let aggCalls = 0;
    let aggDropped = 0;
    for (const v of aggByFunc.values()) {
      aggCalls += v.calls;
      aggDropped += v.dropped;
    }
    pf.jsct_stats = {
      ...(aggBuckets > 0
        ? {
            aggregated_buckets: aggBuckets,
            aggregated_calls: aggCalls,
            aggregated_dropped_detail: aggDropped,
          }
        : {}),
      ...(overflowDropped > 0 ? { overflow_dropped: overflowDropped } : {}),
    };
  }

  // ---- 3. 父链断裂 → incomplete 孤儿（原父引用保留在 broken_parent）----
  for (const n of nodes.values()) {
    if (n.parent !== null && n.parent !== 0 && !nodes.has(n.parent)) {
      n.incomplete = true;
      n.broken_parent = n.parent;
      n.parent = null;
    }
  }

  // ---- 4. children / roots（乱序容错：按 (ts, order) 排序）----
  const sortedNodes = [...nodes.values()].sort(
    (a, b) => a.ts_ms - b.ts_ms || a._order - b._order || a.call_id - b.call_id);
  for (const n of sortedNodes) {
    if (n.parent === null || n.parent === 0) {
      pf.roots.push(n.call_id);
    } else {
      const p = nodes.get(n.parent);
      if (p !== undefined) p.children.push(n.call_id);
    }
  }

  // ---- 5. depth：bin lo16 优先，无 bin 深度时由父链推导 ----
  for (const n of nodes.values()) {
    if (!binDepth.has(n.call_id)) {
      n.depth = derivedDepth(nodes, n.call_id) || 1;
    }
  }

  pf.roots.sort((a, b) =>
    nodes.get(a)!.ts_ms - nodes.get(b)!.ts_ms ||
    nodes.get(a)!._order - nodes.get(b)!._order || a - b);
}

export function derivedDepth(
  nodes: Map<number, CallNode>, cid: number, _guard = 0,
): number | null {
  /** 由 jsonl 父链推导深度（1 起）；链断裂/环 → null。 */
  let d = 1;
  let cur = cid;
  const seen = new Set<number>();
  while (true) {
    const n = nodes.get(cur);
    if (n === undefined || n.parent === null || n.parent === 0) {
      return n !== undefined ? d : null;
    }
    if (seen.has(cur) || _guard > 4096) return null; // 环
    seen.add(cur);
    cur = n.parent;
    d += 1;
    _guard += 1;
  }
}

// ---------------------------------------------------------------- effects
function effectSummary(rec: Rec, log: string, p: string): Rec {
  const out: Rec = {
    log,
    seq: rec["seq"],
    ts: rec["ts"],
    pid: rec["pid"],
    type: rec["type"],
    origin_call_id: (rec["origin_call_id"] as number) || 0,
  };
  for (const k of ["interface", "member", "storageType", "kind"] as const) {
    if (rec[k] !== undefined && rec[k] !== null) out[k] = rec[k];
  }
  if (rec["async_context_id"]) out["async_context_id"] = rec["async_context_id"];
  out["_file"] = path.basename(p);
  return out;
}

function mountEffects(fsSet: ForestSet): void {
  /** 全部 jsonl 记录按 (pid, origin_call_id) 分桶挂节点；0/跨进程 → ambient。 */
  for (const log of EFFECT_LOGS) {
    let paths: string[];
    if (log === "domtrace") {
      const p = path.join(fsSet.traceRoot, "run.jsonl");
      paths = fs.existsSync(p) ? [p] : [];
    } else {
      paths = collectLogFiles(fsSet.traceRoot, log);
    }
    for (const p of paths) {
      for (const rec of readJsonl(p)) {
        const rtype = rec["type"];
        if (rtype === undefined || rtype === null ||
            rtype === "trace_init" || rtype === "context_init") continue;
        if (log === "wasm" && rec["origin_call_id"] === undefined) continue;
        const pid = rec["pid"];
        const oci = (rec["origin_call_id"] as number) || 0;
        const eff = effectSummary(rec, log, p);
        const pf = typeof pid === "number" ? fsSet.forests.get(pid) : undefined;
        if (pf === undefined) {
          eff["ambient_reason"] = "cross_process";
          ambient(fsSet, typeof pid === "number" ? pid : null, eff);
          continue;
        }
        if (oci === 0) {
          eff["ambient_reason"] = "no_js_frame";
          ambient(fsSet, typeof pid === "number" ? pid : null, eff);
          continue;
        }
        const node = pf.nodes.get(oci);
        if (node === undefined) {
          eff["ambient_reason"] = "origin_call_missing";
          pf.unresolved.push(eff);
          continue;
        }
        node.effects.push(eff);
        const acid = rec["async_context_id"];
        if (acid) node.async_from = acid as number;
      }
    }
  }
}

function ambient(fsSet: ForestSet, pid: number | null, eff: Rec): void {
  let pf = pid !== null ? fsSet.forests.get(pid) : undefined;
  if (pf === undefined) {
    // pid 无 jscall 森林（network service 写 cookie 等）→ 选第一个 pid 桶
    if (fsSet.forests.size === 0) return;
    pf = firstForest(fsSet);
  }
  pf.ambient.push(eff);
}

/** Map 迭代序 = 插入序（与 Python dict 语义一致：首个插入的 pid 桶）。 */
function firstForest(fsSet: ForestSet): PidForest {
  return fsSet.forests.values().next().value as PidForest;
}

function mountFlows(fsSet: ForestSet): void {
  /** MCP-3 缝合点：http_packet/index.jsonl 的 (origin_pid, origin_call_id) 复合键。 */
  const idx = path.join(fsSet.traceRoot, "http_packet", "index.jsonl");
  if (!fs.existsSync(idx)) return;
  for (const rec of readJsonl(idx)) {
    const pid = rec["originPid"] ?? rec["origin_pid"];
    const oci = rec["originCallId"] ?? rec["origin_call_id"];
    const pf = typeof pid === "number" ? fsSet.forests.get(pid) : undefined;
    if (pf === undefined || typeof oci !== "number" || oci === 0) continue;
    const node = pf.nodes.get(oci);
    if (node === undefined) continue;
    node.flows.push({
      request_key: rec["requestId"] ?? rec["request_key"],
      method: rec["method"],
      url: rec["url"],
      status: rec["status"],
      duration_ms: rec["durationMs"] ?? rec["duration_ms"],
      from_cache: rec["fromCache"] ?? rec["from_cache"],
      from_service_worker: rec["fromServiceWorker"] ?? rec["from_service_worker"],
      body_sha256: rec["responseSha256"],
      capture_status: rec["correlationStatus"],
      file: rec["file"],
    });
  }
}

// ---------------------------------------------------------------- 序列化
export function fmtDur(us: number): string {
  if (us >= 10000) return `${(us / 1000).toFixed(1)}ms`;
  if (us >= 1000) return `${(us / 1000).toFixed(2)}ms`;
  return `${us}μs`;
}

function ellipsizeHead(s: string): string {
  /** loc 超 58 字符 → "…" + 后 57 字符（Python 切片语义：按 code point）。 */
  return "…" + s.slice(s.length - 57);
}

function nodeLabel(n: CallNode, pf: PidForest): string {
  const fi = funcOf(pf, n.func_id);
  if (fi !== null) {
    let loc = fi.url || "";
    if ([...loc].length > 58) loc = ellipsizeHead(loc);
    const line = loc ? `${loc}:${fi.line}` : "";
    const name = fi.name || '""';
    const raw = `${n.kind} ${name} ${line}`;
    return raw.trimEnd();
  }
  if (n.func_id === 0) return `${n.kind} (native)`;
  return `${n.kind} func#${n.func_id}`;
}

function treeStatsLine(pf: PidForest): string {
  const st = forestStats(pf);
  const ts = st["ts_range"] as number[] | null;
  const span = ts ? `, span ${ts[1] - ts[0]}ms` : "";
  return (
    `# 调用树 pid=${pf.pid}: ${st["calls"]} calls, ${st["roots"]} roots, ` +
    `max_depth ${st["max_depth"]}, exceptions ${st["exceptions"]}${span}`
  );
}

export interface RenderBudget {
  max_depth: number;
  max_nodes: number;
  min_duration_us: number;
  focus: string | null;
  root_call_id: number | null;
  roots_only?: boolean;
  include_exceptions: boolean;
  include_dom: boolean; // effects 挂载渲染（构建始终全挂，渲染裁剪）
  include_http: boolean; // 网络流标记渲染（MCP-3 flows）

  omitted_nodes: number;
  folded_children: number;
  emitted: number;
}

export function defaultBudget(): RenderBudget {
  return {
    max_depth: 6,
    max_nodes: 200,
    min_duration_us: 0,
    focus: null,
    root_call_id: null,
    include_exceptions: true,
    include_dom: true,
    include_http: true,
    omitted_nodes: 0,
    folded_children: 0,
    emitted: 0,
  };
}

function focusMatch(n: CallNode, pf: PidForest, focus: string): boolean {
  if (n.kind.includes(focus)) return true;
  const fi = funcOf(pf, n.func_id);
  if (fi !== null) {
    return fi.name.includes(focus) || fi.url.includes(focus);
  }
  return false;
}

function subtreeKeep(n: CallNode, pf: PidForest, budget: RenderBudget): boolean {
  /** focus 过滤：命中或其后代命中的子树保留。 */
  if (budget.focus === null) return true;
  const stack: CallNode[] = [n];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur.call_id)) continue;
    seen.add(cur.call_id);
    if (focusMatch(cur, pf, budget.focus)) return true;
    for (let i = 0; i < cur.children.length; i++) {
      const child = pf.nodes.get(cur.children[i]);
      if (child) stack.push(child);
    }
  }
  return false;
}

function nodeVisible(n: CallNode, budget: RenderBudget): boolean {
  /** min_duration 裁剪：根节点/异常（include_exceptions）豁免。 */
  if (budget.min_duration_us <= 0) return true;
  if (n.duration_us >= budget.min_duration_us) return true;
  if (n.incomplete || n.open) return true;
  if (budget.include_exceptions && n.exception) return true;
  return false;
}

function countSubtree(n: CallNode, pf: PidForest): number {
  return subtreeSize(pf, n.call_id);
}

export function renderText(
  fsSet: ForestSet, pid?: number | null, budget?: RenderBudget,
): string {
  const b = budget || defaultBudget();
  const out: string[] = [];
  const pids = pid !== undefined && pid !== null && fsSet.forests.has(pid)
    ? [pid]
    : [...fsSet.forests.keys()];
  for (const p of pids) {
    const pf = fsSet.forests.get(p)!;
    out.push(treeStatsLine(pf));
    const jsKeys = Object.keys(pf.jsct_stats);
    if (jsKeys.length > 0) {
      out.push(
        `# jsct: mode=${pf.jsct_mode} paired=${pf.jsct_stats["paired"]}` +
        ` open=${pf.jsct_stats["open_enters"]} orphan_leaves=${pf.jsct_stats["orphan_leaves"]}` +
        ` depth_mismatch=${pf.jsct_stats["depth_mismatches"]}` +
        ` parent_mismatch=${pf.jsct_stats["parent_mismatches"]}`
      );
    }
    let roots = pf.roots;
    if (b.root_call_id !== null) {
      roots = roots.filter((c) => c === b.root_call_id);
      if (roots.length === 0 && pf.nodes.has(b.root_call_id)) {
        roots = [b.root_call_id]; // 非根节点：提升为独立渲染根
      }
    }
    if (b.focus !== null) {
      const matchedRoots = roots.filter((c) => subtreeKeep(pf.nodes.get(c)!, pf, b));
      out.push(`# focus="${b.focus}": filtered_roots=${matchedRoots.length} / total_roots=${roots.length}`);
    }
    renderNodes(pf, roots, 0, b, out);
    if (pf.ambient.length > 0) {
      const counts = new Map<string, number>();
      for (const e of pf.ambient) {
        const k = String(e["log"]);
        counts.set(k, (counts.get(k) || 0) + 1);
      }
      const parts = [...counts.entries()]
        .sort((a, c) => (a[0] < c[0] ? -1 : a[0] > c[0] ? 1 : 0))
        .map(([k, v]) => `${k}×${v}`)
        .join(", ");
      out.push(
        `# ambient（origin_call_id=0/跨进程，不挂树）: ${pf.ambient.length} 条 ` +
        `(${parts})` +
        ` — get_records(log=…) 查看`
      );
    }
    if (pf.unresolved.length > 0) {
      out.push(`# 未解析 effects（origin_call_id 无对应调用）: ${pf.unresolved.length} 条`);
    }
  }
  if (b.omitted_nodes > 0) {
    out.push(
      `# 折叠 ${b.omitted_nodes} 节点 / ${b.folded_children} 处子树折叠` +
      `（max_depth=${b.max_depth} max_nodes=${b.max_nodes}` +
      ` min_duration_us=${b.min_duration_us}）` +
      ` — get_call_detail 或 get_call_tree(focus/root_call_id) 展开`
    );
  }
  return out.join("\n");
}

function renderNodes(
  pf: PidForest, cids: number[], depth: number,
  budget: RenderBudget, out: string[],
): void {
  const nodes = pf.nodes;
  // 耗时降序（§6.3 text 规则；稳定 tiebreak call_id）
  const ordered = cids
    .filter((c) => subtreeKeep(nodes.get(c)!, pf, budget))
    .map((c) => nodes.get(c)!)
    .sort((a, b) => b.duration_us - a.duration_us || a.call_id - b.call_id);
  const kept = ordered.filter((n) => nodeVisible(n, budget));
  const dropped = ordered.length - kept.length;
  if (dropped > 0) {
    let omitted = 0;
    for (const n of ordered.slice(kept.length)) omitted += countSubtree(n, pf);
    budget.omitted_nodes += omitted;
  }
  for (let i = 0; i < kept.length; i++) {
    const n = kept[i];
    if (budget.emitted >= budget.max_nodes) {
      const rest = kept.slice(i);
      let omitted = 0;
      for (const x of rest) omitted += countSubtree(x, pf);
      budget.omitted_nodes += omitted;
      out.push("  ".repeat(depth + 1) + `… +${rest.length} 兄弟节点折叠（max_nodes 预算）`);
      return;
    }
    renderOne(pf, n, depth, budget, out);
  }
}

function renderOne(
  pf: PidForest, n: CallNode, depth: number,
  budget: RenderBudget, out: string[],
): void {
  budget.emitted += 1;
  const indent = "  ".repeat(depth);
  const flags: string[] = [];
  if (n.exception) flags.push("!");
  if (n.open) flags.push("open");
  if (n.incomplete) flags.push("截断孤儿");
  if (n.async_from !== null) flags.push(`async⇢${n.async_from}`);
  const tag = flags.length > 0 ? ` <${flags.join(" ")}>` : "";
  const ev = n.effects.length > 0 && budget.include_dom ? `  ev:${n.effects.length}` : "";
  let fl = "";
  if (n.flows.length > 0 && budget.include_http) {
    const f0 = n.flows[0];
    const sw = f0["from_service_worker"] ? "yes" : "no";
    const cache = f0["from_cache"] ? "yes" : "no";
    const url = String(f0["url"] || "").slice(0, 60);
    const status = f0["status"] !== undefined && f0["status"] !== null
      ? ` →${f0["status"]}` : "";
    const multi = n.flows.length > 1 ? ` [${n.flows.length} flows]` : "";
    fl = `  ⮑ ${f0["method"] ?? "?"} ${url}${status} (sw:${sw} cache:${cache})${multi}`;
  }
  out.push(
    `${indent}[${n.call_id}] ${nodeLabel(n, pf)}  ` +
    `${fmtDur(n.duration_us)}${ev}${fl}${tag}`
  );
  // 子树
  if (n.children.length > 0) {
    if (depth + 1 >= budget.max_depth) {
      const cnt = countSubtree(n, pf) - 1;
      if (cnt > 0) {
        budget.omitted_nodes += cnt;
        budget.folded_children += 1;
        out.push(
          "  ".repeat(depth + 1) +
          `└ … +${cnt} 子调用折叠（depth≥max_depth；` +
          `get_call_detail pid=${pf.pid} call_id=${n.call_id} 展开）`
        );
      }
      return;
    }
    renderNodes(pf, n.children, depth + 1, budget, out);
  }
}

export function renderJson(
  fsSet: ForestSet, pid?: number | null, budget?: RenderBudget,
): Rec {
  const b = budget || defaultBudget();
  let pf: PidForest; // 当前 pid 桶（nodeJson 闭包引用）

  function nodeJson(n: CallNode, depth: number): Rec | null {
    if (!subtreeKeep(n, pf, b) || !nodeVisible(n, b)) {
      b.omitted_nodes += countSubtree(n, pf);
      return null;
    }
    if (b.emitted >= b.max_nodes) {
      b.omitted_nodes += countSubtree(n, pf);
      return null;
    }
    b.emitted += 1;
    const d = nodeToDict(n, funcOf(pf, n.func_id));
    if (!b.include_dom) {
      delete d["effects_count"];
      delete d["effects_sample"];
    }
    if (!b.include_http) delete d["flows_count"];
    if (n.children.length > 0) {
      if (depth + 1 >= b.max_depth) {
        b.omitted_nodes += countSubtree(n, pf) - 1;
        d["children_folded"] = countSubtree(n, pf) - 1;
      } else {
        const kids = n.children.map((c) => nodeJson(pf.nodes.get(c)!, depth + 1));
        d["children"] = kids.filter((k) => k !== null);
      }
    }
    return d;
  }

  const out: Rec = {};
  const pids = pid !== undefined && pid !== null && fsSet.forests.has(pid)
    ? [pid]
    : [...fsSet.forests.keys()];
  const totalMaxNodes = b.max_nodes;
  for (let idx = 0; idx < pids.length; idx++) {
    const p = pids[idx];
    pf = fsSet.forests.get(p)!;
    const remainingPids = pids.length - idx;
    const share = Math.max(1, Math.floor((totalMaxNodes - b.emitted) / remainingPids));
    b.max_nodes = Math.min(totalMaxNodes, b.emitted + share);
    let roots = pf.roots;
    if (b.root_call_id !== null) {
      roots = roots.filter((c) => c === b.root_call_id);
      if (roots.length === 0 && pf.nodes.has(b.root_call_id)) {
        roots = [b.root_call_id];
      }
    }
    const stats = forestStats(pf);
    const totalRoots = roots.length;
    const filteredTrees = roots.map((c) => nodeJson(pf.nodes.get(c)!, 0)).filter((j) => j !== null);
    if (b.focus !== null) {
      stats["total_roots"] = totalRoots;
      stats["filtered_roots"] = filteredTrees.length;
    }
    const entry: Rec = {
      pid: p,
      stats,
      trees: filteredTrees,
    };
    if (pf.ambient.length > 0) {
      const byLog: Rec = {};
      for (const e of pf.ambient) {
        const k = String(e["log"]);
        byLog[k] = (byLog[k] as number || 0) + 1;
      }
      entry["ambient"] = {
        count: pf.ambient.length,
        by_log: byLog,
        sample: pf.ambient.slice(0, 5),
      };
    }
    if (pf.unresolved.length > 0) {
      entry["unresolved_effects"] = {
        count: pf.unresolved.length,
        sample: pf.unresolved.slice(0, 5),
      };
    }
    out[String(p)] = entry;
  }
  b.max_nodes = totalMaxNodes;
  return {
    pids: Object.keys(out),
    forests: out,
    omitted: { nodes: b.omitted_nodes, children_folded: b.folded_children },
    hint: (
      "folded nodes: get_call_detail(pid, call_id) for full subtree; " +
      "get_call_tree(focus=…/root_call_id=…) to narrow"
    ),
  };
}

// ---------------------------------------------------------------- 钻取
export function callDetail(
  fsSet: ForestSet, pid: number, callId: number,
  sourceContextLines = 5,
  opts?: { direction?: "children" | "ancestors" | "both"; maxAncestors?: number },
): Rec | null {
  const pf = fsSet.forests.get(pid);
  if (pf === undefined) return null;
  const n = pf.nodes.get(callId);
  if (n === undefined) return null;
  const direction = opts?.direction || "children";
  const maxAncestors = Math.min(Math.max(opts?.maxAncestors ?? 20, 1), 100);
  const fi = funcOf(pf, n.func_id);
  const out: Rec = {
    pid,
    call_id: callId,
    call: nodeToDict(n, fi),
    jsct_mode: pf.jsct_mode,
    source: n.source,
  };
  // enter/leave 槽字段视角
  const slotView: Rec = {};
  if (n.parent !== null || n.depth) {
    slotView["enter"] = { call_id: callId, parent_call_id: n.parent || 0 };
  }
  slotView["leave"] = {
    duration_us: n.duration_us,
    depth: n.depth,
    func_id: n.func_id,
    opcode: n.opcode,
    pc: n.pc !== null
      ? n.pc
      : n.opcode !== null ? "noPc(Blink 汇点 kLeaveNoPcTag)" : null,
  };
  out["slots"] = slotView;
  // 父节点摘要
  if (n.parent !== null && pf.nodes.has(n.parent)) {
    const p = pf.nodes.get(n.parent)!;
    out["parent"] = nodeToDict(p, funcOf(pf, p.func_id));
  }
  // 4.2 分支前回溯：向上遍历调用栈，返回最近 K 个祖先调用（含专门筛选的 scripted_ancestors）
  if (direction === "ancestors" || direction === "both") {
    const allAncestors: Rec[] = [];
    const scriptedAncestors: Rec[] = [];
    const seen = new Set<number>([callId]);
    let curParent = n.parent;
    while (curParent !== null && curParent !== 0 && !seen.has(curParent) && allAncestors.length < maxAncestors) {
      seen.add(curParent);
      const anc = pf.nodes.get(curParent);
      if (!anc) break;
      const afi = funcOf(pf, anc.func_id);
      const isScripted = anc.kind === "scripted" || anc.kind === "Scripted" ||
        (afi !== null && (afi.kind === "scripted" || afi.kind === "Scripted" || afi.kind === "eval" || !!afi.url));
      const ancEntry: Rec = {
        call_id: anc.call_id,
        parent_call_id: anc.parent || 0,
        depth: anc.depth,
        kind: anc.kind,
        is_scripted: isScripted,
        func_id: anc.func_id,
        func: afi ? funcInfoToDict(afi) : null,
        duration_us: anc.duration_us,
        ts_ms: anc.ts_ms,
        exception: anc.exception,
        effects_count: anc.effects.length,
        ...(anc.args_preview ? { args_preview: anc.args_preview } : {}),
      };
      allAncestors.push(ancEntry);
      if (isScripted) scriptedAncestors.push(ancEntry);
      curParent = anc.parent;
    }
    out["ancestors"] = {
      count: allAncestors.length,
      scripted_count: scriptedAncestors.length,
      truncated: curParent !== null && curParent !== 0 && pf.nodes.has(curParent),
      chain: allAncestors,
      scripted_ancestors: scriptedAncestors,
    };
  }
  // 子调用摘要
  if (direction === "children" || direction === "both") {
    const kids = n.children.map((c) => pf.nodes.get(c)!);
    out["children"] = {
      count: kids.length,
      summary: kids.slice(0, 50).map((k) => ({
        call_id: k.call_id,
        kind: k.kind,
        func: funcOf(pf, k.func_id) ? funcInfoToDict(funcOf(pf, k.func_id)!) : null,
        duration_us: k.duration_us,
        exception: k.exception,
      })),
      truncated: kids.length > 50,
    };
  }
  // 挂载的 DOM/网络记录
  const sortedEffects = [...n.effects].sort((a, c) => {
    const sa = a["seq"], sc = c["seq"];
    const na = sa === undefined || sa === null ? 1 : 0;
    const nc = sc === undefined || sc === null ? 1 : 0;
    if (na !== nc) return na - nc;
    return ((sa as number) || 0) - ((sc as number) || 0);
  });
  out["effects"] = {
    count: n.effects.length,
    records: sortedEffects.slice(0, 50),
    truncated: n.effects.length > 50,
  };
  out["flows"] = n.flows;
  // 源码上下文（script_<sha>_<len>.js；dict.url 无 sha 直连 → 目录扫描启发）
  if (fi !== null && pf.jscall_dir) {
    const scriptPath = findScriptFile(pf.jscall_dir, fi);
    if (scriptPath) {
      let lines: string[] | null = null;
      try {
        lines = fs.readFileSync(scriptPath, "utf8").split("\n");
      } catch {
        lines = null;
      }
      if (lines) {
        const target = Math.min(Math.max(fi.line, 1), lines.length);
        const nCtx = Math.max(0, Math.min(sourceContextLines, 50));
        const lo = Math.max(1, target - nCtx);
        const hi = Math.min(lines.length, target + nCtx);
        const ctxLines: Rec[] = [];
        for (let i = lo; i <= hi; i++) {
          let ln = lines[i - 1];
          if (ln.length > 512) {
            const trimmed = ln.trimStart();
            ln = trimmed.length > 512 ? trimmed.slice(0, 512) + "…" : trimmed;
          }
          ctxLines.push({ n: i, text: ln, mark: i === target });
        }
        out["source_context"] = {
          file: path.basename(scriptPath),
          dict_line: fi.line,
          line_range: [lo, hi],
          lines: ctxLines,
        };
      }
    }
  }
  if (n.async_from !== null) {
    out["async_link"] = {
      async_context_id: n.async_from,
      note: "异步边界软链（不伪造父子边；call_id 链在异步边界断开是原版语义）",
    };
  }
  // P1-1: 根调用调度来源推断（scheduled_by）
  if (n.parent === null || n.parent === 0) {
    const sched = loadSchedulerIndex(fsSet.traceRoot);
    out["scheduled_by"] = inferScheduledBy(
      sched,
      pid,
      n.call_id,
      n.ts_ms,
      fi?.url || "",
      fi?.line || 0,
      fi?.column || 0,
      fi?.name || "",
      n.kind,
    );
  }
  return out;
}

/** P1-1 & P1-3: 列出指定进程/时间窗内的全部 root 调用时间线（含 scheduled_by 调度来源）。 */
export function listRootCalls(
  fsSet: ForestSet,
  opts: {
    pid?: number | null;
    time_range?: [number, number] | null;
    min_duration_us?: number;
    focus?: string | null;
    include_scheduled_by?: boolean;
    limit?: number;
  } = {},
): Rec {
  const pids = opts.pid !== undefined && opts.pid !== null && fsSet.forests.has(opts.pid)
    ? [opts.pid]
    : [...fsSet.forests.keys()];
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const minDur = Math.max(opts.min_duration_us ?? 0, 0);
  const focus = opts.focus || null;
  const tr = opts.time_range || null;
  const sched = opts.include_scheduled_by ? loadSchedulerIndex(fsSet.traceRoot) : null;

  const rootsOut: Rec[] = [];
  let totalRoots = 0;
  let filteredRoots = 0;
  const b = defaultBudget();
  b.focus = focus;

  for (const p of pids) {
    const pf = fsSet.forests.get(p)!;
    totalRoots += pf.roots.length;
    for (const cid of pf.roots) {
      const n = pf.nodes.get(cid)!;
      if (minDur > 0 && n.duration_us < minDur && !n.exception) continue;
      if (tr && (n.ts_ms < tr[0] || n.ts_ms > tr[1])) continue;
      if (focus && !subtreeKeep(n, pf, b)) continue;
      filteredRoots += 1;
      if (rootsOut.length >= limit) continue;
      const fi = funcOf(pf, n.func_id);
      const item: Rec = {
        pid: p,
        call_id: n.call_id,
        ts_ms: n.ts_ms,
        duration_us: n.duration_us,
        kind: n.kind,
        func_id: n.func_id,
        func: fi ? funcInfoToDict(fi) : null,
        children_count: n.children.length,
        effects_count: n.effects.length,
        flows_count: n.flows.length,
        exception: n.exception,
      };
      if (sched) {
        item["scheduled_by"] = inferScheduledBy(
          sched,
          p,
          n.call_id,
          n.ts_ms,
          fi?.url || "",
          fi?.line || 0,
          fi?.column || 0,
          fi?.name || "",
          n.kind,
        );
      }
      rootsOut.push(item);
    }
  }
  rootsOut.sort((a, b2) => ((a["ts_ms"] as number) || 0) - ((b2["ts_ms"] as number) || 0));
  return {
    pids,
    total_roots: totalRoots,
    filtered_roots: filteredRoots,
    returned: rootsOut.length,
    truncated: filteredRoots > rootsOut.length,
    roots: rootsOut,
  };
}
