/** trace 类 tools（设计文档 §4.2）：get_summary/get_records/get_script_source/
 * get_call_tree/get_call_detail/get_func_dict —— Python 版 1:1 移植。 */
import * as fs from "fs";
import * as path from "path";
import * as jsonlDec from "../decoders/jsonl";
import { FuncDict, findScriptFile } from "../decoders/dict";
import { loadFile, pairSlots } from "../decoders/jsct";
import * as ct from "../decoders/calltree";
import type { Session } from "../session";
import { Tailer, collectLogFiles, pidFromFilename, globSync } from "../tailer";
import {
  ToolError, clampLimit, compactRecord, decodeCursor, encodeCursor,
  makeResult, tool, byteLength, TOOLS,
} from "./common";
import { getMgr, sessionOf } from "./control";

type Args = Record<string, any>;
type Rec = Record<string, unknown>;

export const LOG_NAMES = ["domtrace", "jscall", "cookie", "storage", "event", "wasm", "entropy"];

function logPaths(s: Session, log: string): string[] {
  /** log 名 → 文件列表（domtrace = run.jsonl；其余 = <mod>/ 目录收集）。 */
  if (log === "domtrace" || log === "all") {
    const p = path.join(s.trace_root, "run.jsonl");
    return fs.existsSync(p) ? [p] : [];
  }
  if (!["jscall", "cookie", "storage", "event", "wasm", "entropy"].includes(log)) {
    throw new ToolError(`unknown log '${log}'; one of ${LOG_NAMES}`);
  }
  return collectLogFiles(s.trace_root, log);
}

tool(
  "get_summary",
  "Summary of all trace logs in the session trace_root: lines/bytes/type " +
  "histogram/pid set/ts range/last_seq + call stats + file list. ALWAYS call " +
  "this first before drilling into records.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      log: {
        type: "string",
        enum: ["all", "domtrace", "jscall", "cookie", "storage", "event", "wasm", "entropy"],
        default: "all",
      },
    },
  },
)(function getSummary(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const logs: Rec = {};
  const want = args["log"] !== undefined && args["log"] !== null ? args["log"] : "all";
  const names = want === "all" ? LOG_NAMES : [want];
  for (const name of names) {
    const paths = logPaths(s, name);
    if (paths.length === 0) continue;
    let totalLines = 0;
    let totalBytes = 0;
    let totalInvalid = 0;
    const typeHist = new Map<string, number>();
    let pids: number[] = [];
    let tsRange: number[] | null = null;
    let lastSeq: number | null = null;
    const files: Rec[] = [];
    let callsStats: Rec | null = null;
    for (const p of paths) {
      const t = new Tailer(p);
      const lines = t.snapshotLines();
      const sub = jsonlDec.summarizeLines(lines, p);
      const subBytes = jsonlDec.summaryBytes(lines);
      totalLines += sub.lines;
      totalBytes += subBytes;
      totalInvalid += sub.invalid_lines;
      for (const [k, v] of sub.type_histogram) {
        typeHist.set(k, (typeHist.get(k) || 0) + v);
      }
      const union = new Set([...pids, ...sub.pid_set]);
      pids = [...union].sort((a, b) => a - b);
      if (sub.ts_range) {
        tsRange = tsRange === null
          ? sub.ts_range
          : [Math.min(tsRange[0], sub.ts_range[0]), Math.max(tsRange[1], sub.ts_range[1])];
      }
      if (sub.last_seq !== null) {
        lastSeq = lastSeq === null ? sub.last_seq : Math.max(lastSeq, sub.last_seq);
      }
      files.push({ path: p, bytes: subBytes, lines: sub.lines });
      if (name === "jscall") {
        const st = jsonlDec.callStatsFromLines(lines);
        if (callsStats === null) {
          callsStats = st as unknown as Rec;
        } else {
          for (const k of ["total_calls", "root_calls", "exceptions"]) {
            callsStats[k] = (callsStats[k] as number) + (st as any)[k];
          }
          const mergedSlowest = [
            ...(callsStats["slowest"] as Rec[]), ...(st.slowest as Rec[]),
          ].sort((a, b) =>
            ((b["duration_us"] as number) || 0) - ((a["duration_us"] as number) || 0));
          callsStats["slowest"] = mergedSlowest.slice(0, 5);
        }
      }
    }
    const histEntry: Rec = {};
    [...typeHist.entries()]
      .sort((a, b) => b[1] - a[1])
      .forEach(([k, v]) => { histEntry[k] = v; });
    const entry: Rec = {
      lines: totalLines,
      bytes: totalBytes,
      invalid_lines: totalInvalid,
      type_histogram: histEntry,
      pid_set: pids,
      ts_range: tsRange,
      last_seq: lastSeq,
      files,
    };
    if (callsStats !== null) entry["call_stats"] = callsStats;
    // JSCT 槽计数（完整树在 get_call_tree）
    const jsctInfo = name === "jscall" ? jsctInfoOf(s) : null;
    if (jsctInfo) entry["jsct"] = jsctInfo;
    logs[name] = entry;
  }
  return makeResult({
    session_id: s.session_id, trace_root: s.trace_root, logs,
  });
});

function jsctInfoOf(s: Session): Rec | null {
  const d = path.join(s.trace_root, "jscall");
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return null;
  const out: Rec = {};
  for (const p of globSync(path.join(d, "trace_jscall_process_*.bin")).sort()) {
    const pid = pidFromFilename(p.replace(".bin", ".jsonl"), "jscall");
    let slots;
    try {
      slots = loadFile(p).slots;
    } catch {
      continue;
    }
    const pairing = pairSlots(slots);
    out[String(pid)] = {
      file: p,
      slots: slots.length,
      paired: pairing.paired.size,
      open_enters: pairing.openEnters.size,
      orphan_leaves: pairing.orphanLeaves.size,
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

tool(
  "get_records",
  "Paginated drill-down into a trace log with filters. compact mode folds " +
  "stack to top-1 frame and truncates value fields to 80 chars; records " +
  "carry _file/_offset provenance. Cursor = base64 {log, byte_offset, last_seq}.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      log: {
        type: "string",
        enum: ["domtrace", "jscall", "cookie", "storage", "event", "wasm", "entropy"],
        default: "domtrace",
      },
      filters: {
        type: "object",
        properties: {
          type: { type: "array", items: { type: "string" } },
          interface: { type: "string" },
          member: { type: "string" },
          origin_call_id: { type: "integer" },
          pid: { type: "integer" },
          url_contains: { type: "string" },
          since_seq: { type: "integer" },
          text: { type: "string" },
        },
      },
      cursor: { type: "string" },
      limit: { type: "integer", default: 50 },
      mode: { type: "string", enum: ["compact", "raw"], default: "compact" },
    },
  },
)(function getRecords(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  let log = args["log"] !== undefined && args["log"] !== null ? args["log"] : "domtrace";
  const filters = args["filters"] || {};
  const limit = clampLimit(args["limit"]);
  const mode = args["mode"] !== undefined && args["mode"] !== null ? args["mode"] : "compact";

  let cur: Rec = {};
  if (args["cursor"]) {
    try {
      cur = decodeCursor(args["cursor"]) as Rec;
    } catch (e) {
      throw new ToolError(`bad cursor: ${(e as Error).message}`);
    }
    log = (cur["log"] as string) || log;
  }

  const paths = logPaths(s, log);
  if (paths.length === 0) {
    throw new ToolError(`no files for log '${log}' under ${s.trace_root}`);
  }

  const sinceSeq = filters["since_seq"] !== undefined
    ? filters["since_seq"] : cur["since_seq"];
  let typeFilter = filters["type"];
  if (typeof typeFilter === "string") typeFilter = [typeFilter];
  const textFilter = filters["text"];
  const urlFilter = filters["url_contains"];

  const startOffsets = (cur["offsets"] || {}) as Rec;
  const matched: Rec[] = [];
  let totalSeen = 0;
  const scanBudget = 200000; // 单次扫描行预算（防大文件全扫卡顿）
  // 游标推进规则：只推进到"已返回页面最后一条记录的行末"；溢出条不推进
  const committed: Rec = { ...startOffsets };
  const nextOffsets: Rec = { ...startOffsets };
  let truncatedByBudget = false;

  outer:
  for (const p of paths) {
    const off0 = (startOffsets[p] as number) || 0;
    for (const [off, line] of readLinesFrom(p, off0)) {
      totalSeen += 1;
      if (totalSeen > scanBudget) {
        truncatedByBudget = true;
        break outer;
      }
      const rec = jsonlDec.parseLine(line);
      const lineEnd = off + byteLength(line) + 1;
      nextOffsets[p] = lineEnd;
      if (rec === null) continue;
      if (!matchRecord(rec, filters, typeFilter, textFilter, urlFilter, sinceSeq)) continue;
      const item = mode === "raw"
        ? rec
        : compactRecord(rec, relPath(p, s.trace_root), off);
      matched.push(item);
      if (matched.length <= limit) {
        committed[p] = lineEnd; // 页内记录：安全推进
      } else {
        nextOffsets[p] = committed[p]; // 溢出：回退到最后页内行末
        break outer;
      }
    }
  }
  if (truncatedByBudget && matched.length <= limit) {
    // 预算中断：只推进到已返回页
    for (const k of Object.keys(nextOffsets)) delete nextOffsets[k];
    Object.assign(nextOffsets, committed);
  }

  const hasMore = matched.length > limit;
  const page = matched.slice(0, limit);
  let cursorOut: string | null = null;
  if (hasMore || truncatedByBudget) {
    cursorOut = encodeCursor({
      log, offsets: nextOffsets,
      since_seq: sinceSeq !== undefined ? sinceSeq : null,
    });
  }
  return makeResult({
    session_id: s.session_id,
    log,
    records: page,
    next_cursor: cursorOut,
    total_matching_est: matched.length,
    truncated: !!(hasMore || truncatedByBudget),
  });
});

function relPath(p: string, root: string): string {
  /** os.path.relpath（限定本仓用法：p == root + '/*'）。 */
  if (p.startsWith(root + path.sep)) return p.slice(root.length + 1);
  if (p.startsWith(root)) return p.slice(root.length);
  return p;
}

function readLinesFrom(p: string, offset: number): Array<[number, string]> {
  /** 从字节偏移读完整行（独立读，不影响共享游标；半行丢弃）。 */
  const out: Array<[number, string]> = [];
  let data: Buffer;
  try {
    const fd = fs.openSync(p, "r");
    try {
      const size = Math.max(0, fs.fstatSync(fd).size - offset);
      data = Buffer.alloc(size);
      if (size > 0) fs.readSync(fd, data, 0, size, offset);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return out;
  }
  let start = 0;
  while (true) {
    const nl = data.indexOf(0x0a, start);
    if (nl < 0) break;
    let end = nl;
    if (end > start && data[end - 1] === 0x0d) end--;
    out.push([offset + start, data.toString("utf8", start, end)]);
    start = nl + 1;
  }
  return out;
}

function matchRecord(
  rec: Rec, filters: Rec, typeFilter: string[] | undefined,
  textFilter: string | undefined, urlFilter: string | undefined,
  sinceSeq: unknown,
): boolean {
  if (typeFilter && typeFilter.length > 0 && !typeFilter.includes(rec["type"] as string)) {
    return false;
  }
  if (sinceSeq !== undefined && sinceSeq !== null) {
    const seq = rec["seq"];
    if (seq === undefined || seq === null || seq < (sinceSeq as number)) return false;
  }
  for (const k of ["interface", "member", "pid", "origin_call_id"]) {
    if (filters[k] !== undefined && filters[k] !== null && rec[k] !== filters[k]) {
      return false;
    }
  }
  if (urlFilter) {
    const hay = rec["url"];
    if (typeof hay !== "string" || !hay.includes(urlFilter)) {
      const stack = rec["stack"];
      const ok = Array.isArray(stack) && stack.length > 0 &&
        stack.some((fr) =>
          typeof fr === "object" && fr !== null &&
          String((fr as Rec)["file"] || "").includes(urlFilter));
      if (!ok) return false;
    }
  }
  if (textFilter) {
    if (!JSON.stringify(rec).includes(textFilter)) return false;
  }
  return true;
}

tool(
  "get_script_source",
  "Read a captured script source (script_<sha256>_<len>.js or " +
  "eval_<sha256>_<len>.js under jscall/), with line pagination.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      sha256: { type: "string" },
      func_id: { type: "integer" },
      url_contains: { type: "string" },
      line_range: {
        type: "array", items: { type: "integer" },
        description: "[start, end] 1-based inclusive",
      },
      max_bytes: { type: "integer", default: 65536 },
      trim_leading_whitespace: { type: "boolean", default: false },
    },
  },
)(function getScriptSource(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const jscallDir = path.join(s.trace_root, "jscall");
  if (!fs.existsSync(jscallDir) || !fs.statSync(jscallDir).isDirectory()) {
    throw new ToolError(`no jscall dir under ${s.trace_root}`);
  }
  const files = [
    ...globSync(path.join(jscallDir, "script_*.js")),
    ...globSync(path.join(jscallDir, "eval_*.js")),
  ].sort();
  if (files.length === 0) {
    throw new ToolError("no captured script sources (MOZ_DOM_JSCALL_SOURCE=1?)");
  }

  let target: string | null = null;
  if (args["sha256"]) {
    target = files.find((f) => path.basename(f).includes(args["sha256"])) || null;
  }
  if (args["url_contains"]) {
    // dict url 启发式（多 script 候选按内容签名消歧；URL 直接在内容/文件名找）
    for (const f of files) {
      let head = "";
      try {
        const buf = fs.readFileSync(f);
        let i = 0;
        const cap = Math.min(buf.length, 2_000_000);
        while (i < cap) {
          const b = buf[i];
          if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) i++;
          else break;
        }
        head = buf.subarray(i, i + 8192).toString("utf8");
      } catch {
        continue;
      }
      if (head.includes(args["url_contains"]) ||
          path.basename(f).includes(args["url_contains"])) {
        target = f;
        break;
      }
    }
    if (target === null) {
      // dict 命中但内容不匹配 → 单 script 候选才兜底
      const dicts = globSync(path.join(jscallDir, "*.dict.jsonl")).sort();
      let hit = false;
      for (const dp of dicts) {
        for (const fi of new FuncDict(dp).all()) {
          if (fi.url.includes(args["url_contains"])) { hit = true; break; }
        }
        if (hit) break;
      }
      if (hit && files.length === 1) target = files[0];
    }
  } else if (args["func_id"]) {
    const dicts = globSync(path.join(jscallDir, "*.dict.jsonl")).sort();
    for (const dp of dicts) {
      const fi = new FuncDict(dp).get(args["func_id"]);
      if (fi) {
        const cand = findScriptFile(jscallDir, fi);
        if (cand) target = cand;
        break;
      }
    }
  }
  if (target === null && files.length === 1) target = files[0];
  if (target === null) {
    throw new ToolError(`cannot resolve script (${files.length} candidates); pass sha256`);
  }

  const maxBytes = Math.min(
    args["max_bytes"] !== undefined ? args["max_bytes"] : 65536, 65536);
  const fullBuf = fs.readFileSync(target);
  let sliceBuf = fullBuf;
  let leadingTrimmedBytes = 0;
  if (args["trim_leading_whitespace"]) {
    let idx = 0;
    while (idx < fullBuf.length) {
      const b = fullBuf[idx];
      if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) idx++;
      else break;
    }
    leadingTrimmedBytes = idx;
    sliceBuf = fullBuf.subarray(idx);
  }
  const raw = sliceBuf.subarray(0, maxBytes).toString("utf8");
  const truncated = sliceBuf.length > maxBytes;
  let lines = raw.split("\n");
  const totalLines = lines.length;
  let rngDesc: [number, number];
  const rng = args["line_range"];
  if (rng) {
    const lo = parseInt(String(rng[0]), 10);
    const hi = parseInt(String(rng[1]), 10);
    lines = lines.slice(Math.max(0, lo - 1), hi);
    rngDesc = [lo, Math.min(hi, totalLines)];
  } else {
    rngDesc = [1, totalLines];
  }
  return makeResult({
    file: target,
    sha256: path.basename(target).replace(/^(script|eval)_/, "").split("_")[0],
    bytes: fullBuf.length,
    leading_whitespace_trimmed_bytes: leadingTrimmedBytes,
    total_lines: totalLines,
    line_range: rngDesc,
    truncated,
    lines: lines.map((ln, i) => ({ n: rngDesc![0] + i, text: ln })),
  });
});

tool(
  "get_call_tree",
  "JSCT call-tree rendering: which JS call did what, as a causal tree " +
  "(jsonl fun_call rows = parent edges, JSCT enter/leave slots = " +
  "depth/opcode/pc cross-validation, DOM/cookie/storage/event records " +
  "mounted as per-node effects, origin_call_id=0/cross-process in the " +
  "ambient bucket). Hot inner functions (>320 calls by default) are folded " +
  "into call_aggregate (reported in stats.jsct.aggregated_buckets/aggregated_calls; " +
  "configurable at browser_start via extra_env.MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT='5000' or '0' to disable). " +
  "Budgeted: max_nodes=200 default, folded subtrees carry get_call_detail hints.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      root_call_id: { type: "integer", description: "render only this subtree" },
      max_depth: { type: "integer", default: 6, maximum: 64 },
      max_nodes: { type: "integer", default: 200, maximum: 2000 },
      min_duration_us: { type: "integer", default: 0 },
      focus: {
        type: "string",
        description: "func name/url/kind substring; keep hit subtrees + paths to them",
      },
      include: {
        type: "object",
        properties: {
          exceptions: { type: "boolean", default: true },
          dom: {
            type: "boolean", default: true,
            description: "render mounted DOM/cookie/storage/event effect counts",
          },
          http: {
            type: "boolean", default: true,
            description: "render network flow markers (MCP-3 http_packet)",
          },
        },
      },
      format: { type: "string", enum: ["text", "json"], default: "text" },
    },
  },
)(function getCallTree(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const fsSet = ct.buildForest(s.trace_root);
  if (fsSet.forests.size === 0) {
    throw new ToolError(
      `no jscall trace under ${s.trace_root} (need browser_start with ` +
      `trace_profile='jscall' or better; check get_summary)`);
  }
  const pid = args["pid"];
  if (pid !== undefined && pid !== null && !fsSet.forests.has(pid)) {
    throw new ToolError(
      `pid ${pid} has no jscall forest; known: ${[...fsSet.forests.keys()]}`);
  }
  const inc = args["include"] || {};
  const budget = ct.defaultBudget();
  budget.max_depth = Math.min(Math.max(intOr(args["max_depth"], 6), 1), 64);
  budget.max_nodes = Math.min(Math.max(intOr(args["max_nodes"], 200), 1), 2000);
  budget.min_duration_us = Math.max(intOr(args["min_duration_us"], 0), 0);
  budget.focus = args["focus"] || null;
  budget.root_call_id = args["root_call_id"] !== undefined ? args["root_call_id"] : null;
  budget.include_exceptions = inc["exceptions"] !== undefined ? !!inc["exceptions"] : true;
  budget.include_dom = inc["dom"] !== undefined ? !!inc["dom"] : true;
  budget.include_http = inc["http"] !== undefined ? !!inc["http"] : true;
  const fmt = args["format"] !== undefined && args["format"] !== null ? args["format"] : "text";
  if (fmt === "json") {
    return makeResult({
      session_id: s.session_id,
      trace_root: s.trace_root,
      ...ct.renderJson(fsSet, pid, budget) as Rec,
    });
  }
  const text = ct.renderText(fsSet, pid, budget);
  return makeResult({
    session_id: s.session_id,
    trace_root: s.trace_root,
    format: "text",
    tree: text,
    omitted: { nodes: budget.omitted_nodes, children_folded: budget.folded_children },
    hint: (
      "folded: get_call_detail(pid, call_id) to expand one call; " +
      "get_call_tree(focus=…, root_call_id=…, max_depth/max_nodes) to widen"),
  });
});

function intOr(v: unknown, dflt: number): number {
  if (v === undefined || v === null) return dflt;
  const n = typeof v === "number" ? v : parseInt(String(v), 10);
  if (!Number.isFinite(n) || n === 0) return dflt;
  return n;
}

tool(
  "get_call_detail",
  "Full detail of one call: enter/leave slot fields (parent, depth, " +
  "opcode/pc or noPc tag), func dict metadata, source context lines " +
  "(script_<sha>.js around dict line), children summary, and all " +
  "DOM/network records attached via origin_call_id.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      call_id: { type: "integer" },
      source_context_lines: { type: "integer", default: 5, maximum: 50 },
    },
    required: ["pid", "call_id"],
  },
)(function getCallDetail(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const pid = args["pid"];
  const callId = args["call_id"];
  if (pid === undefined || pid === null || callId === undefined || callId === null) {
    throw new ToolError(
      "get_call_detail requires pid and call_id (from get_call_tree output)");
  }
  const fsSet = ct.buildForest(s.trace_root);
  if (fsSet.forests.size === 0) {
    throw new ToolError(`no jscall trace under ${s.trace_root}`);
  }
  if (!fsSet.forests.has(pid)) {
    throw new ToolError(
      `pid ${pid} has no jscall forest; known: ${[...fsSet.forests.keys()]}`);
  }
  const nCtx = Math.min(Math.max(intOr(args["source_context_lines"], 5), 0), 50);
  const d = ct.callDetail(fsSet, pid, callId, nCtx);
  if (d === null) {
    throw new ToolError(
      `call (pid=${pid}, call_id=${callId}) not found; use get_call_tree to list call_ids`);
  }
  return makeResult({ session_id: s.session_id, ...d });
});

tool(
  "get_func_dict",
  "Paginated dump of jscall dict.jsonl (func_id -> script url/line mapping).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      kind: { type: "string" },
      url_contains: { type: "string" },
      cursor: { type: "string" },
    },
  },
)(function getFuncDict(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const d = path.join(s.trace_root, "jscall");
  const dicts = globSync(path.join(d, "*.dict.jsonl")).sort();
  if (dicts.length === 0) {
    throw new ToolError(`no dict.jsonl under ${d}`);
  }
  const out: Rec[] = [];
  for (const dp of dicts) {
    if (args["pid"]) {
      const filePid = pidFromFilename(dp.replace(".dict.jsonl", ".jsonl"), "jscall");
      if (filePid !== args["pid"]) continue;
    }
    const fd = new FuncDict(dp);
    for (const fi of fd.all()) {
      if (args["kind"] && fi.kind !== args["kind"]) continue;
      if (args["url_contains"] && !fi.url.includes(args["url_contains"])) continue;
      out.push({ dict: path.basename(dp), ...fi });
    }
  }
  const page = out.slice(0, clampLimit(50));
  return makeResult({
    session_id: s.session_id,
    funcs: page,
    total: out.length,
    truncated: out.length > page.length,
  });
});

// 命名导出（单测 / e2e 脚本直接驱动 handler 用；与 Python 模块级函数名对应）
export const getSummary = TOOLS.get("get_summary")!.handler;
export const getRecords = TOOLS.get("get_records")!.handler;
export const getScriptSource = TOOLS.get("get_script_source")!.handler;
export const getCallTree = TOOLS.get("get_call_tree")!.handler;
export const getCallDetail = TOOLS.get("get_call_detail")!.handler;
export const getFuncDict = TOOLS.get("get_func_dict")!.handler;
