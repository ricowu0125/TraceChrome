/** trace 类 tools（设计文档 §4.2）：get_summary/get_records/get_script_source/
 * get_call_tree/get_call_detail/get_func_dict —— Python 版 1:1 移植。 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import * as jsonlDec from "../decoders/jsonl";
import { FuncDict, findScriptFile } from "../decoders/dict";
import { loadFile, pairSlots } from "../decoders/jsct";
import * as ct from "../decoders/calltree";
import * as hp from "../decoders/httpacket";
import { loadContextRegistry, enrichRecordWithRealm, streamLines } from "../decoders/context";
import type { Session } from "../session";
import { collectLogFiles, pidFromFilename, globSync } from "../tailer";
import {
  ToolError, clampLimit, compactRecord, decodeCursor, encodeCursor,
  makeResult, tool, TOOLS, applyWhere, projectItems, matchWhere, truncateText,
  resolveDotPath, parseAllowedJsonValue,
} from "./common";
import { getMgr, sessionOf } from "./control";

type Args = Record<string, any>;
type Rec = Record<string, unknown>;

export const LOG_NAMES = ["domtrace", "jscall", "algo", "cookie", "storage", "event", "wasm", "entropy", "http_packet"];

function logPaths(s: Session, log: string): string[] {
  /** log 名 → 文件列表（domtrace = run.jsonl；其余 = <mod>/ 目录收集）。 */
  if (log === "domtrace" || log === "all") {
    const p = path.join(s.trace_root, "run.jsonl");
    return fs.existsSync(p) ? [p] : [];
  }
  if (!["jscall", "algo", "cookie", "storage", "event", "wasm", "entropy"].includes(log)) {
    throw new ToolError(`unknown log '${log}'; one of ${LOG_NAMES}`);
  }
  return collectLogFiles(s.trace_root, log);
}

interface CachedFileSummary {
  cache_version?: number;
  size: number;
  mtimeMs: number;
  lines: number;
  invalid_lines: number;
  type_histogram: Record<string, number>;
  source_histogram?: Record<string, number>;
  pid_set: number[];
  ts_range: [number, number] | null;
  last_seq: number | null;
  degraded: boolean;
  degraded_reasons: string[];
  call_stats?: {
    total_calls: number;
    root_calls: number;
    exceptions: number;
    slowest: Rec[];
  };
}

const SUMMARY_CACHE_VERSION = 2;

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function summarizeFileStreamingCached(
  traceRoot: string,
  filePath: string,
  logName: string,
  cacheObj: Record<string, CachedFileSummary>,
): { summary: CachedFileSummary; dirty: boolean } {
  const isJscall = logName === "jscall";
  const isEntropy = logName === "entropy";
  const st = fs.statSync(filePath);
  const key = relPath(filePath, traceRoot);
  const prev = cacheObj[key];
  if (prev && prev.cache_version === SUMMARY_CACHE_VERSION &&
      prev.size === st.size && prev.mtimeMs === st.mtimeMs &&
      (!isJscall || prev.call_stats !== undefined)) {
    return { summary: prev, dirty: false };
  }

  let lines = 0;
  let invalid = 0;
  const hist: Record<string, number> = {};
  const sourceHist: Record<string, number> = {};
  const pids = new Set<number>();
  let tsMin: number | null = null;
  let tsMax: number | null = null;
  let lastSeq: number | null = null;
  let degraded = false;
  const degradedReasons = new Set<string>();

  let totalCalls = 0;
  let rootCalls = 0;
  let exceptions = 0;
  const slowest: Array<{ dur: number; rec: Rec }> = [];

  const filePid = pidFromFilename(filePath, logName);
  if (filePid !== null) pids.add(filePid);

  streamLines(filePath, (line) => {
    lines += 1;
    let rec: Rec | null = null;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rec = parsed as Rec;
      }
    } catch {
      rec = null;
    }
    if (!rec) {
      invalid += 1;
      return;
    }
    const rawType = typeof rec["type"] === "string" && rec["type"].length > 0 ? rec["type"] : null;
    const rawSource = typeof rec["source"] === "string" && rec["source"].length > 0 ? rec["source"] : null;
    if (rawSource) {
      sourceHist[rawSource] = (sourceHist[rawSource] || 0) + 1;
    }
    // F3: entropy records carry `source` (Date.now / Math.random / crypto.randomUUID / ...) without `type`;
    // keep `type_histogram` semantically accurate ("entropy" instead of "unknown") AND expose `source_histogram`.
    const t = rawType || (isEntropy && rawSource ? "entropy" : (rawSource || "unknown"));
    hist[t] = (hist[t] || 0) + 1;
    if (t === "jscall_degraded" || t === "jscall_overflow") {
      degraded = true;
      degradedReasons.add(String(rec["reason"] || t));
    }
    if (typeof rec["pid"] === "number") pids.add(rec["pid"]);
    if (typeof rec["ts"] === "number") {
      if (tsMin === null || rec["ts"] < tsMin) tsMin = rec["ts"];
      if (tsMax === null || rec["ts"] > tsMax) tsMax = rec["ts"];
    }
    if (typeof rec["seq"] === "number") {
      if (lastSeq === null || rec["seq"] > lastSeq) lastSeq = rec["seq"];
    }
    if (isJscall && t === "call") {
      totalCalls += 1;
      if (!rec["origin_call_id"]) rootCalls += 1;
      if (rec["exception"]) exceptions += 1;
      const dur = typeof rec["duration_us"] === "number" ? rec["duration_us"] : 0;
      if (slowest.length < 5 || dur > slowest[slowest.length - 1].dur) {
        slowest.push({
          dur,
          rec: {
            call_id: rec["seq"],
            func_id: rec["func_id"],
            duration_us: dur,
            kind: rec["kind"],
            pid: rec["pid"],
          },
        });
        slowest.sort((a, b) => b.dur - a.dur);
        if (slowest.length > 5) slowest.length = 5;
      }
    }
  });

  const summary: CachedFileSummary = {
    cache_version: SUMMARY_CACHE_VERSION,
    size: st.size,
    mtimeMs: st.mtimeMs,
    lines,
    invalid_lines: invalid,
    type_histogram: hist,
    ...(Object.keys(sourceHist).length > 0 ? { source_histogram: sourceHist } : {}),
    pid_set: [...pids].sort((a, b) => a - b),
    ts_range: tsMin !== null && tsMax !== null ? [tsMin, tsMax] : null,
    last_seq: lastSeq,
    degraded,
    degraded_reasons: [...degradedReasons],
    ...(isJscall ? {
      call_stats: {
        total_calls: totalCalls,
        root_calls: rootCalls,
        exceptions,
        slowest: slowest.map((x) => x.rec),
      },
    } : {}),
  };
  cacheObj[key] = summary;
  return { summary, dirty: true };
}

tool(
  "get_summary",
  "Summary of all trace logs in the session trace_root (including http_packet " +
  "network summary, detected realms, and degraded/overflow indicators): streaming " +
  "O(1)-memory scan with sidecar cache (_mcp_summary_cache.json) for instant repeat " +
  "calls even on GB-scale logs. Small-output-first workflow: ALWAYS call get_summary " +
  "first -> then get_api_footprint / get_records(mode='aggregate') / list_scripts -> single detail.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      log: {
        type: "string",
        enum: ["all", "domtrace", "jscall", "algo", "cookie", "storage", "event", "wasm", "entropy", "http_packet"],
        default: "all",
      },
    },
  },
)(function getSummary(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const logs: Rec = {};
  const want = args["log"] !== undefined && args["log"] !== null ? args["log"] : "all";
  const names = want === "all" ? LOG_NAMES : [want];
  const cachePath = path.join(s.trace_root, "_mcp_summary_cache.json");
  let summaryCache: Record<string, CachedFileSummary> = {};
  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      if (parsed && typeof parsed === "object") summaryCache = parsed as Record<string, CachedFileSummary>;
    }
  } catch { /* ignore */ }
  let cacheDirty = false;
  let anyDegraded = false;
  const allDegradedReasons = new Set<string>();

  for (const name of names) {
    if (name === "http_packet") {
      const hpSum = hp.summarizeHttpPackets(s.trace_root);
      if (hpSum) logs["http_packet"] = hpSum;
      continue;
    }
    const paths = logPaths(s, name);
    if (paths.length === 0) continue;
    let totalLines = 0;
    let totalBytes = 0;
    let totalInvalid = 0;
    const typeHist = new Map<string, number>();
    const sourceHist = new Map<string, number>();
    let pids: number[] = [];
    let tsRange: number[] | null = null;
    let lastSeq: number | null = null;
    const files: Rec[] = [];
    let callsStats: Rec | null = null;
    let logDegraded = false;
    for (const p of paths) {
      let res: { summary: CachedFileSummary; dirty: boolean };
      try {
        res = summarizeFileStreamingCached(s.trace_root, p, name, summaryCache);
      } catch {
        continue;
      }
      if (res.dirty) cacheDirty = true;
      const sub = res.summary;
      totalLines += sub.lines;
      totalBytes += sub.size;
      totalInvalid += sub.invalid_lines;
      if (sub.degraded) {
        logDegraded = true;
        anyDegraded = true;
        for (const r of sub.degraded_reasons) allDegradedReasons.add(r);
      }
      for (const [k, v] of Object.entries(sub.type_histogram)) {
        typeHist.set(k, (typeHist.get(k) || 0) + v);
      }
      if (sub.source_histogram) {
        for (const [k, v] of Object.entries(sub.source_histogram)) {
          sourceHist.set(k, (sourceHist.get(k) || 0) + v);
        }
      }
      const union = new Set([...pids, ...sub.pid_set]);
      pids = [...union].sort((a, b) => a - b);
      if (sub.ts_range) {
        tsRange = tsRange === null
          ? [...sub.ts_range]
          : [Math.min(tsRange[0], sub.ts_range[0]), Math.max(tsRange[1], sub.ts_range[1])];
      }
      if (sub.last_seq !== null) {
        lastSeq = lastSeq === null ? sub.last_seq : Math.max(lastSeq, sub.last_seq);
      }
      files.push({ path: p, bytes: sub.size, lines: sub.lines });
      if (name === "jscall" && sub.call_stats) {
        const st = sub.call_stats;
        if (callsStats === null) {
          callsStats = {
            total_calls: st.total_calls,
            root_calls: st.root_calls,
            exceptions: st.exceptions,
            slowest: [...st.slowest],
          };
        } else {
          callsStats["total_calls"] = (callsStats["total_calls"] as number) + st.total_calls;
          callsStats["root_calls"] = (callsStats["root_calls"] as number) + st.root_calls;
          callsStats["exceptions"] = (callsStats["exceptions"] as number) + st.exceptions;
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
    const sourceEntry: Rec = {};
    [...sourceHist.entries()]
      .sort((a, b) => b[1] - a[1])
      .forEach(([k, v]) => { sourceEntry[k] = v; });
    const entry: Rec = {
      lines: totalLines,
      bytes: totalBytes,
      invalid_lines: totalInvalid,
      type_histogram: histEntry,
      ...(Object.keys(sourceEntry).length > 0 ? { source_histogram: sourceEntry } : {}),
      pid_set: pids,
      ts_range: tsRange,
      last_seq: lastSeq,
      ...(logDegraded ? { degraded: true } : {}),
      files,
    };
    if (callsStats !== null) entry["call_stats"] = callsStats;
    // JSCT 槽计数（大 .bin 文件 >16MB 直接 O(1) stat 推算槽数，防 OOM）
    const jsctInfo = name === "jscall" ? jsctInfoOf(s) : null;
    if (jsctInfo) entry["jsct"] = jsctInfo;
    logs[name] = entry;
  }
  if (cacheDirty) {
    writeJsonAtomic(cachePath, summaryCache);
  }
  const ctxReg = loadContextRegistry(s.trace_root);
  const realms = ctxReg.realms.slice(0, 40).map((r) => ({
    realm_id: r.realm_id,
    pid: r.pid,
    context_id: r.context_id,
    realm_kind: r.realm_kind,
    execution_context_url: r.execution_context_url,
    frame_url: r.frame_url,
    world: r.world,
  }));
  const workerInstances = ctxReg.workerInstances.slice(0, 40).map((w) => ({
    worker_instance_id: w.worker_instance_id,
    object_id: w.object_id,
    pid: w.pid,
    status: w.status,
    script_url: w.script_url,
    creator_realm_id: w.creator_realm_id,
    creator_realm_kind: w.creator_realm_kind,
    creator_context_url: w.creator_context_url,
    creator_call_id: w.creator_call_id,
    constructed_seq: w.constructed_seq,
    terminated_seq: w.terminated_seq,
    execution_context_id: w.execution_context_id,
    execution_realm_id: w.execution_realm_id,
    execution_context_url: w.execution_context_url,
    ...(w.blob_source ? { blob_source: w.blob_source } : {}),
  }));
  return makeResult({
    session_id: s.session_id,
    trace_root: s.trace_root,
    ...(anyDegraded ? { degraded: true, degraded_reasons: [...allDegradedReasons] } : {}),
    logs,
    ...(realms.length > 0 ? { realms } : {}),
    ...(workerInstances.length > 0 ? { worker_instances: workerInstances } : {}),
  }, { traceRoot: s.trace_root, toolName: "get_summary" });
});

function jsctInfoOf(s: Session): Rec | null {
  const d = path.join(s.trace_root, "jscall");
  if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) return null;
  const out: Rec = {};
  for (const p of globSync(path.join(d, "trace_jscall_process_*.bin")).sort()) {
    const pid = pidFromFilename(p.replace(".bin", ".jsonl"), "jscall");
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (st.size > 16 * 1024 * 1024) {
      out[String(pid)] = {
        file: p,
        bytes: st.size,
        slots: Math.floor(Math.max(0, st.size - 16) / 16),
        paired_skipped: "bin_gt_16mb",
      };
      continue;
    }
    let slots;
    try {
      slots = loadFile(p).slots;
    } catch {
      continue;
    }
    const pairing = pairSlots(slots);
    out[String(pid)] = {
      file: p,
      bytes: st.size,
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
  "Paginated or aggregated drill-down into a trace log with streaming O(1)-memory " +
  "scan, lazy byte-offset seq index for fast since_seq seeking on GB-scale files, " +
  "and realm enrichment (execution_context_url/frame_url/realm_kind). Modes: " +
  "'compact' (top-1 stack, 80-char values unless max_bytes_per_field=0), 'raw' (full records), " +
  "'aggregate' (server-side groupBy summary), 'timeline' (chronological cookie/storage lifecycle). " +
  "Supports interfaces/members/exclude_interfaces/wildcard interface/since_seq/until_seq/" +
  "worker_instance_id/exception_name/stack_func/stack_col_gte/stack_col_lte/fields/exclude_fields/where/max_bytes_per_field.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      log: {
        type: "string",
        enum: ["domtrace", "jscall", "algo", "cookie", "storage", "event", "wasm", "entropy"],
        default: "domtrace",
      },
      since_seq: { type: "integer", description: "shorthand for filters.since_seq (inclusive)" },
      until_seq: { type: "integer", description: "shorthand for filters.until_seq (inclusive)" },
      filters: {
        type: "object",
        properties: {
          type: { type: "array", items: { type: "string" } },
          interface: { type: "string", description: "exact interface name or wildcard pattern (e.g. 'GPU*')" },
          interfaces: { type: "array", items: { type: "string" }, description: "multi-interface OR match (wildcards supported)" },
          exclude_interfaces: { type: "array", items: { type: "string" }, description: "exclude matching interfaces (wildcards supported)" },
          member: { type: "string" },
          members: { type: "array", items: { type: "string" }, description: "multi-member OR match" },
          origin_call_id: { type: "integer" },
          pid: { type: "integer" },
          context_id: { type: "integer" },
          realm_kind: { type: "string", enum: ["window", "iframe", "worker", "about_blank"] },
          worker_instance_id: { type: "string", description: "filter records belonging to a specific worker_instance_id" },
          url_contains: { type: "string" },
          since_seq: { type: "integer" },
          until_seq: { type: "integer" },
          exception_name: { type: "string", description: "match exception name (e.g. 'NotAllowedError', 'SecurityError')" },
          stack_func: { type: "string", description: "match stack frame func substring" },
          stack_col_gte: { type: "integer", description: "match any stack frame with col >= N" },
          stack_col_lte: { type: "integer", description: "match any stack frame with col <= N" },
          text: { type: "string" },
        },
      },
      group_by: {
        type: "array",
        items: { type: "string" },
        description: "for mode='aggregate': fields to group by (default ['interface','member','type'])",
      },
      where: { type: "object", description: "generic field filter (exact / {contains} / {regex} / {in} / {gte,lte,gt,lt,ne})" },
      fields: { type: "array", items: { type: "string" }, description: "project only these fields (dot paths supported)" },
      exclude_fields: { type: "array", items: { type: "string" }, description: "drop noisy fields such as ['stack','thisObj'] (dot paths supported)" },
      max_bytes_per_field: { type: "integer", description: "clamp individual field values to N UTF-8 bytes (0 = no truncation even in compact mode)" },
      cursor: { type: "string" },
      limit: { type: "integer", default: 50 },
      mode: { type: "string", enum: ["compact", "raw", "aggregate", "timeline"], default: "compact" },
    },
  },
)(function getRecords(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  let log = args["log"] !== undefined && args["log"] !== null ? args["log"] : "domtrace";
  const filters = { ...(args["filters"] || {}) };
  const mode = args["mode"] !== undefined && args["mode"] !== null ? args["mode"] : "compact";
  const where = args["where"] as Record<string, any> | undefined;
  const fields = args["fields"] as string[] | undefined;
  const excludeFields = args["exclude_fields"] as string[] | undefined;
  const maxBytesPerField = args["max_bytes_per_field"] as number | undefined;
  const ctxReg = loadContextRegistry(s.trace_root);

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
  if (paths.length === 0 && !(mode === "timeline" && log === "cookie" && hp.hasHttpPacket(s.trace_root))) {
    throw new ToolError(`no files for log '${log}' under ${s.trace_root}`);
  }

  const sinceSeq = args["since_seq"] !== undefined
    ? args["since_seq"]
    : (filters["since_seq"] !== undefined ? filters["since_seq"] : cur["since_seq"]);
  const untilSeq = args["until_seq"] !== undefined
    ? args["until_seq"]
    : (filters["until_seq"] !== undefined ? filters["until_seq"] : cur["until_seq"]);
  let typeFilter = filters["type"];
  if (typeof typeFilter === "string") typeFilter = [typeFilter];
  const textFilter = filters["text"];
  const urlFilter = filters["url_contains"];

  // Resolve worker_instance_id -> allowed execution_realm_ids for fast matching
  let allowedWorkerRealmIds: Set<string> | null = null;
  if (filters["worker_instance_id"]) {
    const wid = String(filters["worker_instance_id"]);
    allowedWorkerRealmIds = new Set<string>();
    for (const wi of ctxReg.workerInstances) {
      if (wi.worker_instance_id === wid && wi.execution_realm_id) {
        allowedWorkerRealmIds.add(wi.execution_realm_id);
      }
    }
  }

  // ---- P0-1: server-side aggregate mode ----
  if (mode === "aggregate") {
    const groupBy: string[] = Array.isArray(args["group_by"]) && args["group_by"].length > 0
      ? args["group_by"]
      : ["interface", "member", "type"];
    const limit = clampLimit(args["limit"] ?? 200);
    const buckets = new Map<string, {
      key: Rec;
      count: number;
      first_seq: number | null;
      last_seq: number | null;
      sample_args: unknown;
      sample_value: unknown;
      execution_context_url: string;
      frame_url: string;
      realm_kind: string;
      pids: Set<number>;
    }>();
    let totalMatched = 0;

    for (const p of paths) {
      streamLines(p, (line) => {
        const rec = jsonlDec.parseLine(line);
        if (rec === null) return;
        const rtype = rec["type"];
        if (rtype === "trace_init" || rtype === "context_init") return;
        const enriched = enrichRecordWithRealm(rec, ctxReg);
        if (!matchRecord(enriched, filters, typeFilter, textFilter, urlFilter, sinceSeq, untilSeq, allowedWorkerRealmIds)) return;
        if (where && !matchWhere(enriched, where)) return;
        totalMatched += 1;

        const keyObj: Rec = {};
        const keyParts: string[] = [];
        for (const f of groupBy) {
          const res = resolveDotPath(enriched, f);
          let v: unknown;
          if (res.status === "ok") {
            v = res.value !== null && typeof res.value === "object"
              ? JSON.stringify(res.value)
              : res.value;
          } else if (res.status === "null") {
            v = null;
          } else if (res.status === "invalid_json") {
            v = "<invalid_json>";
          } else {
            v = "<missing>";
          }
          keyObj[f] = v;
          keyParts.push(`${res.status}:${String(v)}`);
        }
        const kStr = keyParts.join("\x1f");
        let b = buckets.get(kStr);
        const seq = typeof rec["seq"] === "number" ? rec["seq"] : null;
        if (!b) {
          b = {
            key: keyObj,
            count: 0,
            first_seq: seq,
            last_seq: seq,
            sample_args: rec["args"] !== undefined ? truncateText(JSON.stringify(rec["args"]), 120) : undefined,
            sample_value: rec["value"] !== undefined ? truncateText(typeof rec["value"] === "string" ? rec["value"] : JSON.stringify(rec["value"]), 120) : undefined,
            execution_context_url: String(enriched["execution_context_url"] || ""),
            frame_url: String(enriched["frame_url"] || ""),
            realm_kind: String(enriched["realm_kind"] || "window"),
            pids: new Set<number>(),
          };
          buckets.set(kStr, b);
        }
        b.count += 1;
        if (seq !== null) {
          if (b.first_seq === null || seq < b.first_seq) b.first_seq = seq;
          if (b.last_seq === null || seq > b.last_seq) b.last_seq = seq;
        }
        if (typeof rec["pid"] === "number") b.pids.add(rec["pid"]);
      });
    }

    const sorted = [...buckets.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, limit)
      .map((b) => {
        const row: Rec = {
          key: b.key,
          count: b.count,
          first_seq: b.first_seq,
          last_seq: b.last_seq,
          execution_context_url: b.execution_context_url,
          frame_url: b.frame_url,
          realm_kind: b.realm_kind,
          pids: [...b.pids].sort((x, y) => x - y),
        };
        if (b.sample_args !== undefined) row["sample_args"] = b.sample_args;
        if (b.sample_value !== undefined) row["sample_value"] = b.sample_value;
        return row;
      });

    return makeResult({
      session_id: s.session_id,
      log,
      mode: "aggregate",
      group_by: groupBy,
      total_matched: totalMatched,
      unique_groups: buckets.size,
      truncated: buckets.size > sorted.length,
      groups: projectItems(sorted, fields, maxBytesPerField, excludeFields),
    }, { traceRoot: s.trace_root, toolName: "get_records_aggregate" });
  }

  // ---- P2-4: cookie / storage timeline mode ----
  if (mode === "timeline") {
    const limit = clampLimit(args["limit"] ?? 100);
    const events: Rec[] = [];

    if (log === "cookie") {
      // 1) cookie/*.jsonl
      for (const p of paths) {
        streamLines(p, (line) => {
          const rec = jsonlDec.parseLine(line);
          if (!rec || rec["type"] === "trace_init") return;
          const enriched = enrichRecordWithRealm(rec, ctxReg);
          if (!matchRecord(enriched, filters, typeFilter, textFilter, urlFilter, sinceSeq, untilSeq, allowedWorkerRealmIds)) return;
          if (where && !matchWhere(enriched, where)) return;
          const member = String(rec["member"] || "");
          const rtype = String(rec["type"] || "");
          let op = rtype;
          if (member === "SetCookieFromHttp" || rec["fromHttp"]) op = "http_set";
          else if (member === "SetCookieFromString") op = "js_set";
          else if (rtype === "cookieWrites" || member === "SetCanonicalCookie") op = "jar_write";
          else if (rtype.toLowerCase().includes("read") || member.toLowerCase().includes("get")) op = "read";
          const attrs = (rec["attributes"] || {}) as Rec;
          events.push({
            ts: rec["ts"] ?? 0,
            seq: rec["seq"],
            op,
            source: rec["source"] ?? (rec["fromHttp"] ? "http" : "js"),
            name: rec["name"] ?? "",
            value_preview: truncateText(String(rec["value"] ?? ""), 64),
            host: attrs["host"] ?? rec["baseDomain"] ?? "",
            path: attrs["path"] ?? "/",
            http_only: attrs["httpOnly"] ?? null,
            secure: attrs["secure"] ?? null,
            same_site: attrs["sameSite"] ?? null,
            url: rec["url"] ?? "",
            pid: rec["pid"],
            origin_call_id: rec["origin_call_id"] ?? 0,
          });
        });
      }
      // 2) Correlate with http_packet Set-Cookie & Cookie headers
      if (hp.hasHttpPacket(s.trace_root)) {
        const idxRows = hp.readIndex(s.trace_root);
        for (const ir of idxRows) {
          const reqUrl = String(ir["url"] || "");
          if (urlFilter && !reqUrl.includes(urlFilter)) continue;
          const pkt = hp.readPacket(s.trace_root, String(ir["file"] || ""));
          if (!pkt) continue;
          const reqKey = String(ir["requestId"] || "");
          const tsStart = typeof ir["startMs"] === "number" ? ir["startMs"] : 0;
          const tsEnd = typeof ir["endMs"] === "number" ? ir["endMs"] : tsStart;

          const collectHeaders = (hdrs: unknown): Array<[string, string]> => {
            const out: Array<[string, string]> = [];
            if (Array.isArray(hdrs)) {
              for (const h of hdrs) {
                if (h && typeof h === "object") {
                  out.push([String((h as Rec)["name"] || ""), String((h as Rec)["value"] || "")]);
                }
              }
            } else if (hdrs && typeof hdrs === "object") {
              for (const [k, v] of Object.entries(hdrs as Rec)) {
                if (Array.isArray(v)) {
                  for (const item of v) out.push([k, String(item)]);
                } else if (v !== undefined && v !== null) {
                  out.push([k, String(v)]);
                }
              }
            }
            return out;
          };

          for (const [hk, hv] of collectHeaders(pkt["requestHeaders"])) {
            if (hk.toLowerCase() === "cookie" && hv) {
              const names = hv.split(";").map((s2) => s2.trim().split("=")[0]).filter(Boolean);
              const ev: Rec = {
                ts: tsStart,
                op: "http_send",
                source: "http_request",
                request_key: reqKey,
                method: ir["method"],
                status: ir["status"],
                cookie_names: names,
                value_preview: truncateText(hv, 80),
                url: reqUrl,
                origin_pid: ir["originPid"] ?? 0,
                origin_call_id: ir["originCallId"] ?? 0,
              };
              if (!textFilter || JSON.stringify(ev).includes(textFilter)) {
                if (!where || matchWhere(ev, where)) events.push(ev);
              }
            }
          }
          for (const [hk, hv] of collectHeaders(pkt["responseHeaders"])) {
            if (hk.toLowerCase() === "set-cookie" && hv) {
              const firstPart = hv.split(";")[0] || "";
              const eqIdx = firstPart.indexOf("=");
              const cname = eqIdx >= 0 ? firstPart.slice(0, eqIdx).trim() : firstPart.trim();
              const cval = eqIdx >= 0 ? firstPart.slice(eqIdx + 1).trim() : "";
              const ev: Rec = {
                ts: tsEnd,
                op: "http_set_cookie_header",
                source: "http_response",
                request_key: reqKey,
                method: ir["method"],
                status: ir["status"],
                name: cname,
                value_preview: truncateText(cval, 64),
                raw_preview: truncateText(hv, 120),
                url: reqUrl,
                origin_pid: ir["originPid"] ?? 0,
                origin_call_id: ir["originCallId"] ?? 0,
              };
              if (!textFilter || JSON.stringify(ev).includes(textFilter)) {
                if (!where || matchWhere(ev, where)) events.push(ev);
              }
            }
          }
        }
      }
    } else if (log === "storage") {
      for (const p of paths) {
        streamLines(p, (line) => {
          const rec = jsonlDec.parseLine(line);
          if (!rec || rec["type"] === "trace_init") return;
          const enriched = enrichRecordWithRealm(rec, ctxReg);
          if (!matchRecord(enriched, filters, typeFilter, textFilter, urlFilter, sinceSeq, untilSeq, allowedWorkerRealmIds)) return;
          if (where && !matchWhere(enriched, where)) return;
          events.push({
            ts: rec["ts"] ?? 0,
            seq: rec["seq"],
            storage_type: rec["storageType"] ?? "",
            op: rec["op"] ?? rec["type"],
            key: rec["key"] ?? "",
            old_value: truncateText(String(rec["oldValue"] ?? ""), 64),
            new_value: truncateText(String(rec["newValue"] ?? rec["value"] ?? ""), 64),
            changed: rec["changed"] ?? null,
            origin: rec["origin"] ?? "",
            url: rec["url"] ?? "",
            pid: rec["pid"],
            origin_call_id: rec["origin_call_id"] ?? 0,
            realm_kind: enriched["realm_kind"],
          });
        });
      }
    } else {
      for (const p of paths) {
        streamLines(p, (line) => {
          const rec = jsonlDec.parseLine(line);
          if (!rec || rec["type"] === "trace_init") return;
          const enriched = enrichRecordWithRealm(rec, ctxReg);
          if (!matchRecord(enriched, filters, typeFilter, textFilter, urlFilter, sinceSeq, untilSeq, allowedWorkerRealmIds)) return;
          if (where && !matchWhere(enriched, where)) return;
          events.push(compactRecord(enriched, relPath(p, s.trace_root), null, maxBytesPerField));
          if (events.length >= limit * 2) return false;
        });
      }
    }

    events.sort((a, b) => ((a["ts"] as number) || 0) - ((b["ts"] as number) || 0));
    const page = projectItems(events.slice(0, limit), fields, maxBytesPerField, excludeFields);
    return makeResult({
      session_id: s.session_id,
      log,
      mode: "timeline",
      total: events.length,
      truncated: events.length > page.length,
      events: page,
    }, { traceRoot: s.trace_root, toolName: `get_records_timeline_${log}` });
  }

  // ---- Standard paginated compact / raw mode (streaming O(1) RAM + lazy seq index) ----
  const limit = clampLimit(args["limit"]);
  const startOffsets = (cur["offsets"] || {}) as Rec;
  const matched: Rec[] = [];
  let scannedLines = 0;
  const scanBudget = 200000; // 单次扫描行预算（防大文件全扫卡顿）
  // F1: 分离 scannedOffsets（已扫描推进位置）与 lookahead 回退（仅在读到第 limit+1 条匹配项时回退到其起点）
  const nextOffsets: Rec = { ...startOffsets };
  let truncatedByBudget = false;
  let stopAll = false;

  // 1.4 / 1.5 / 2.2: Generic ObjectLineageIndex + per-canvas 2D context_state & draw_sequence_id across domtrace
  const canvasStates = new Map<string, Record<string, unknown>>();
  const canvasDrawCounts = new Map<string, { seqIdx: number; opsSinceRead: number }>();
  const objectLineage = new Map<string, Rec>();
  const callSeqToObj = new Map<string, { thisObjId: string; iface: string; member: string; argsPreview?: unknown }>();
  const CANVAS_2D_IFACES = new Set(["CanvasRenderingContext2D", "OffscreenCanvasRenderingContext2D"]);
  const CANVAS_STATE_SETTERS = new Set([
    "set font", "set fillStyle", "set strokeStyle", "set textBaseline",
    "set textAlign", "set globalAlpha", "set shadowBlur", "set shadowColor",
    "set shadowOffsetX", "set shadowOffsetY", "set lineWidth", "set direction",
  ]);
  const CANVAS_READ_MEMBERS = new Set(["getImageData", "toDataURL", "toBlob", "convertToBlob"]);
  const CANVAS_TEXT_MEMBERS = new Set(["measureText", "fillText", "strokeText"]);

  const effectiveSinceSeq = typeof sinceSeq === "number"
    ? sinceSeq
    : (where && typeof where["seq"] === "object" && where["seq"] !== null && typeof where["seq"]["gte"] === "number"
      ? Number(where["seq"]["gte"])
      : null);
  const filterPid = typeof filters["pid"] === "number" ? filters["pid"] : null;

  for (const p of paths) {
    if (stopAll) break;
    // If file is per-PID (jscall/event/cookie/storage/wasm/entropy) and filters.pid does not match, skip whole file!
    if (filterPid !== null && log !== "domtrace") {
      const fpid = pidFromFilename(p, log);
      if (fpid !== null && fpid !== filterPid) continue;
    }
    let off0 = (startOffsets[p] as number) || 0;
    if (off0 === 0 && effectiveSinceSeq !== null && effectiveSinceSeq > 0) {
      off0 = findSeekOffsetForSeq(s.trace_root, p, effectiveSinceSeq, filterPid);
    }

    streamLines(p, (line, off, lineEnd) => {
      if (scannedLines >= scanBudget) {
        truncatedByBudget = true;
        stopAll = true;
        return false;
      }
      scannedLines += 1;
      const rec = jsonlDec.parseLine(line);
      nextOffsets[p] = lineEnd;
      if (rec === null) return;

      // Update generic ObjectLineageIndex & per-canvas state/draw sequence BEFORE filtering
      let ctxStateSnap: Record<string, unknown> | null = null;
      let drawSeqMeta: { draw_sequence_id: string; ops_since_last_read: number } | null = null;
      let lineageSnap: Rec | null = null;
      if (log === "domtrace") {
        const rtype = String(rec["type"] || "");
        const iface = String(rec["interface"] || "");
        const member = String(rec["member"] || "");
        const thisObj = rec["thisObj"] as Rec | undefined;
        const valObj = rec["valueObj"] as Rec | undefined;
        const objId = thisObj && typeof thisObj["id"] === "string" ? thisObj["id"] : "";
        const valObjId = valObj && typeof valObj["id"] === "string" ? valObj["id"] : "";
        const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
        const seqNum = typeof rec["seq"] === "number" ? rec["seq"] : 0;

        if (valObjId && valObjId !== objId && (rtype === "call" || rtype === "construct" || rtype === "get")) {
          const argObjs = Array.isArray(rec["argObjs"]) ? (rec["argObjs"] as Rec[]) : [];
          const firstArgObj = argObjs.length > 0 ? argObjs[0] : null;
          const lin: Rec = {
            created_by: `${iface}.${member}`,
            created_by_seq: seqNum,
            ...(objId ? { owner_object_id: objId, owner_class: thisObj?.["class"] } : {}),
            ...(firstArgObj && typeof firstArgObj["id"] === "string"
              ? {
                  target_object_id: firstArgObj["id"],
                  target_class: firstArgObj["class"],
                  ...(member === "getComputedStyle" ? { target_element_id: firstArgObj["id"] } : {}),
                }
              : {}),
            ...(Array.isArray(rec["args"]) && (rec["args"] as unknown[]).length > 0
              ? { args_preview: truncateText(JSON.stringify(rec["args"]), 120) }
              : {}),
          };
          objectLineage.set(`${pid}:${valObjId}`, lin);
        } else if (rtype === "construct" && valObjId) {
          objectLineage.set(`${pid}:${valObjId}`, {
            created_by: `${iface}.constructor`,
            created_by_seq: seqNum,
            ...(Array.isArray(rec["args"]) && (rec["args"] as unknown[]).length > 0
              ? { args_preview: truncateText(JSON.stringify(rec["args"]), 120) }
              : {}),
          });
        }

        if (seqNum > 0 && (rtype === "call" || rtype === "get") && rec["promise_id"] !== undefined) {
          callSeqToObj.set(`${pid}:${seqNum}`, {
            thisObjId: objId,
            iface,
            member,
            ...(Array.isArray(rec["args"]) && (rec["args"] as unknown[]).length > 0
              ? { argsPreview: truncateText(JSON.stringify(rec["args"]), 120) }
              : {}),
          });
        }

        if (rtype === "promise_settle" && typeof rec["call_seq"] === "number" && rec["call_seq"] > 0) {
          const cinfo = callSeqToObj.get(`${pid}:${rec["call_seq"]}`);
          if (cinfo) {
            const recvLin = cinfo.thisObjId ? objectLineage.get(`${pid}:${cinfo.thisObjId}`) : undefined;
            if (recvLin || cinfo.argsPreview !== undefined) {
              lineageSnap = {
                ...(recvLin || {}),
                ...(cinfo.thisObjId ? { receiver_object_id: cinfo.thisObjId } : {}),
                ...(cinfo.argsPreview !== undefined ? { call_args_preview: cinfo.argsPreview } : {}),
              };
            }
          }
        } else if (objId && rtype !== "construct") {
          const lin = objectLineage.get(`${pid}:${objId}`);
          if (lin) lineageSnap = lin;
        }

        if (objId && (CANVAS_2D_IFACES.has(iface) || iface === "HTMLCanvasElement" || iface === "OffscreenCanvas")) {
          const ckey = `${pid}:${objId}`;
          if (CANVAS_STATE_SETTERS.has(member)) {
            let st = canvasStates.get(ckey);
            if (!st) { st = {}; canvasStates.set(ckey, st); }
            st[member.slice(4)] = rec["value"];
          }
          let dc = canvasDrawCounts.get(ckey);
          if (!dc) { dc = { seqIdx: 0, opsSinceRead: 0 }; canvasDrawCounts.set(ckey, dc); }
          if (CANVAS_READ_MEMBERS.has(member)) {
            dc.seqIdx += 1;
            drawSeqMeta = {
              draw_sequence_id: `${pid}:${objId}:${dc.seqIdx}`,
              ops_since_last_read: dc.opsSinceRead,
            };
            dc.opsSinceRead = 0;
          } else if (CANVAS_2D_IFACES.has(iface) && !member.startsWith("get ")) {
            dc.opsSinceRead += 1;
          }
          if (CANVAS_TEXT_MEMBERS.has(member)) {
            const st = canvasStates.get(ckey);
            if (st && Object.keys(st).length > 0) ctxStateSnap = { ...st };
          }
        }
      }

      const enriched = enrichRecordWithRealm(rec, ctxReg);
      if (lineageSnap) enriched["object_lineage"] = lineageSnap;
      if (ctxStateSnap) enriched["context_state"] = ctxStateSnap;
      if (drawSeqMeta) {
        enriched["draw_sequence_id"] = drawSeqMeta.draw_sequence_id;
        enriched["ops_since_last_read"] = drawSeqMeta.ops_since_last_read;
      }
      if (enriched["type"] === "promise_settle" && enriched["state"] === "fulfilled" && enriched["resolved_value"] === undefined) {
        enriched["resolved_value"] = enriched["bufferSummary"] !== undefined ? enriched["bufferSummary"] : enriched["value"];
      }

      if (!matchRecord(enriched, filters, typeFilter, textFilter, urlFilter, sinceSeq, untilSeq, allowedWorkerRealmIds)) return;
      if (where && !matchWhere(enriched, where)) return;
      const item = mode === "raw"
        ? (() => {
            const out: Rec = { ...enriched };
            if (typeof enriched["value"] === "string") {
              const p2 = parseAllowedJsonValue(enriched["value"]);
              if (p2.status === "parsed_json") {
                out["value_parsed"] = p2.parsed;
                out["value_parse_status"] = "parsed_json";
              } else if (p2.status === "invalid_json") {
                out["value_parse_status"] = "invalid_json";
              }
            }
            return out;
          })()
        : compactRecord(enriched, relPath(p, s.trace_root), off, maxBytesPerField);
      matched.push(item);
      if (matched.length > limit) {
        // F1: 仅在命中下一页 lookahead（第 limit+1 条匹配）时把游标定位到该匹配行起点，
        // 避免丢弃它；若只是扫描预算耗尽，保留 nextOffsets 的真实扫描推进位置！
        nextOffsets[p] = off;
        stopAll = true;
        return false;
      }
    }, off0);
  }

  const hasMore = matched.length > limit;
  const page = projectItems(matched.slice(0, limit), fields, maxBytesPerField, excludeFields);
  let cursorOut: string | null = null;
  if (hasMore || truncatedByBudget) {
    cursorOut = encodeCursor({
      log, offsets: nextOffsets,
      since_seq: sinceSeq !== undefined ? sinceSeq : null,
      until_seq: untilSeq !== undefined ? untilSeq : null,
    });
  }
  const cursorAdvanced = cursorOut !== null &&
    JSON.stringify(nextOffsets) !== JSON.stringify(startOffsets);
  return makeResult({
    session_id: s.session_id,
    log,
    records: page,
    next_cursor: cursorOut,
    total_matching_est: page.length,
    scanned_lines: scannedLines,
    scan_limited: truncatedByBudget,
    cursor_advanced: cursorAdvanced,
    truncated: !!(hasMore || truncatedByBudget),
  }, { traceRoot: s.trace_root, toolName: "get_records" });
});

function relPath(p: string, root: string): string {
  /** os.path.relpath（限定本仓用法：p == root + '/*'）。 */
  if (p.startsWith(root + path.sep)) return p.slice(root.length + 1);
  if (p.startsWith(root)) return p.slice(root.length);
  return p;
}

interface SeqIndexEntry {
  size: number;
  mtimeMs: number;
  monotonic: boolean;
  points: Array<{ off: number; seq: number }>;
  byPid: Record<string, Array<{ off: number; seq: number }>>;
}

function findSeekOffsetForSeq(
  traceRoot: string,
  filePath: string,
  sinceSeq: number,
  pidFilter: number | null,
): number {
  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return 0;
  }
  if (st.size < 8 * 1024 * 1024) return 0; // <8MB scans in <30ms directly

  const idxPath = path.join(traceRoot, "_mcp_seq_index.json");
  let allIdx: Record<string, SeqIndexEntry> = {};
  try {
    if (fs.existsSync(idxPath)) {
      const parsed = JSON.parse(fs.readFileSync(idxPath, "utf8"));
      if (parsed && typeof parsed === "object") allIdx = parsed as Record<string, SeqIndexEntry>;
    }
  } catch { /* ignore */ }

  const key = relPath(filePath, traceRoot);
  let entry = allIdx[key];
  if (!entry || entry.size !== st.size || entry.mtimeMs !== st.mtimeMs) {
    const STEP = 4 * 1024 * 1024;
    const points: Array<{ off: number; seq: number }> = [];
    const byPid: Record<string, Array<{ off: number; seq: number }>> = {};
    let nextMark = 0;
    const nextPidMark: Record<string, number> = {};
    let prevSeq = -1;
    let monotonic = true;
    const seqRe = /"seq":(\d+)/;
    const pidRe = /"pid":(\d+)/;
    streamLines(filePath, (line, off) => {
      if (off < nextMark && Object.keys(nextPidMark).length > 0) {
        // Still check if a new PID or PID checkpoint needs recording every 4MB
      }
      const sm = seqRe.exec(line);
      if (!sm) return;
      const seq = Number(sm[1]);
      if (seq < prevSeq) monotonic = false;
      prevSeq = seq;
      if (off >= nextMark) {
        points.push({ off, seq });
        nextMark = off + STEP;
      }
      const pm = pidRe.exec(line);
      if (pm) {
        const pk = pm[1];
        const pmMark = nextPidMark[pk] || 0;
        if (off >= pmMark) {
          if (!byPid[pk]) byPid[pk] = [];
          byPid[pk].push({ off, seq });
          nextPidMark[pk] = off + STEP;
        }
      }
    });
    entry = { size: st.size, mtimeMs: st.mtimeMs, monotonic, points, byPid };
    allIdx[key] = entry;
    writeJsonAtomic(idxPath, allIdx);
  }

  const arr = pidFilter !== null
    ? (entry.byPid[String(pidFilter)] || [])
    : (entry.monotonic ? entry.points : []);
  if (arr.length === 0) return 0;
  let bestOff = 0;
  for (const pt of arr) {
    if (pt.seq < sinceSeq) bestOff = pt.off;
    else break;
  }
  return bestOff;
}

function wildcardMatches(pattern: string, value: string): boolean {
  if (!pattern.includes("*")) return value === pattern;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(value);
}

function matchRecord(
  rec: Rec, filters: Rec, typeFilter: string[] | undefined,
  textFilter: string | undefined, urlFilter: string | undefined,
  sinceSeq: unknown, untilSeq?: unknown,
  allowedWorkerRealmIds?: Set<string> | null,
): boolean {
  if (typeFilter && typeFilter.length > 0 && !typeFilter.includes(rec["type"] as string)) {
    return false;
  }
  if (sinceSeq !== undefined && sinceSeq !== null) {
    const seq = rec["seq"];
    if (typeof seq !== "number" || seq < (sinceSeq as number)) return false;
  }
  if (untilSeq !== undefined && untilSeq !== null) {
    const seq = rec["seq"];
    if (typeof seq !== "number" || seq > (untilSeq as number)) return false;
  }
  const iface = String(rec["interface"] || "");
  if (filters["interface"] !== undefined && filters["interface"] !== null) {
    if (!wildcardMatches(String(filters["interface"]), iface)) return false;
  }
  if (Array.isArray(filters["interfaces"]) && filters["interfaces"].length > 0) {
    const ok = filters["interfaces"].some((pat: unknown) => wildcardMatches(String(pat), iface));
    if (!ok) return false;
  }
  if (Array.isArray(filters["exclude_interfaces"]) && filters["exclude_interfaces"].length > 0) {
    const hit = filters["exclude_interfaces"].some((pat: unknown) => wildcardMatches(String(pat), iface));
    if (hit) return false;
  }
  const member = String(rec["member"] || "");
  if (filters["member"] !== undefined && filters["member"] !== null) {
    if (member !== String(filters["member"])) return false;
  }
  if (Array.isArray(filters["members"]) && filters["members"].length > 0) {
    if (!filters["members"].includes(member)) return false;
  }
  for (const k of ["pid", "origin_call_id", "context_id", "realm_kind"]) {
    if (filters[k] !== undefined && filters[k] !== null && rec[k] !== filters[k]) {
      return false;
    }
  }
  if (allowedWorkerRealmIds !== null && allowedWorkerRealmIds !== undefined) {
    const rid = String(rec["execution_realm_id"] || `${rec["pid"] || 0}:${rec["context_id"] || 0}`);
    if (!allowedWorkerRealmIds.has(rid)) return false;
  }
  if (filters["exception_name"]) {
    const wantExc = String(filters["exception_name"]);
    const excName = String(rec["exception_name"] || "");
    const excDetail = (rec["exception_detail"] || {}) as Rec;
    const rejReason = (rec["rejected_reason"] || {}) as Rec;
    const excStr = typeof rec["exception"] === "string" ? rec["exception"] : "";
    const matchedExc =
      excName === wantExc ||
      String(excDetail["name"] || "") === wantExc ||
      String(rejReason["name"] || "") === wantExc ||
      excStr.includes(wantExc);
    if (!matchedExc) return false;
  }
  if (filters["stack_func"] || filters["stack_col_gte"] !== undefined || filters["stack_col_lte"] !== undefined) {
    const stack = rec["stack"];
    if (!Array.isArray(stack) || stack.length === 0) return false;
    const wantFunc = filters["stack_func"] ? String(filters["stack_func"]) : null;
    const colGte = filters["stack_col_gte"] !== undefined && filters["stack_col_gte"] !== null
      ? Number(filters["stack_col_gte"]) : null;
    const colLte = filters["stack_col_lte"] !== undefined && filters["stack_col_lte"] !== null
      ? Number(filters["stack_col_lte"]) : null;
    const frameHit = stack.some((fr) => {
      if (!fr || typeof fr !== "object") return false;
      const fo = fr as Rec;
      if (wantFunc && !String(fo["func"] || "").includes(wantFunc)) return false;
      const col = typeof fo["col"] === "number" ? fo["col"] : (typeof fo["column"] === "number" ? fo["column"] : null);
      if (colGte !== null && (col === null || col < colGte)) return false;
      if (colLte !== null && (col === null || col > colLte)) return false;
      return true;
    });
    if (!frameHit) return false;
  }
  if (urlFilter) {
    const hay = rec["url"];
    const ctxUrl = rec["execution_context_url"];
    if ((typeof hay !== "string" || !hay.includes(urlFilter)) &&
        (typeof ctxUrl !== "string" || !ctxUrl.includes(urlFilter))) {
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
  "Read a captured script or eval source (script_<sha256>_<len>.js or " +
  "eval_<sha256>_<len>.js under jscall/). Supports line_range, byte_range " +
  "[start, end] (essential for 600KB+ single-line minified scripts), " +
  "around_col {line, col, radius}, and trim_leading_whitespace. Use list_scripts first to discover sha256.",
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
      byte_range: {
        type: "array", items: { type: "integer" },
        description: "[start, end] 0-based byte slice (clamped to max_bytes) for single-line/minified scripts",
      },
      around_col: {
        type: "object",
        properties: {
          line: { type: "integer", description: "1-based line number" },
          col: { type: "integer", description: "1-based column number" },
          radius: { type: "integer", default: 240, description: "chars before & after col" },
        },
        description: "extract snippet centered at line:col in one call",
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
      const dicts = globSync(path.join(jscallDir, "*.dict.jsonl")).sort();
      for (const dp of dicts) {
        for (const fi of new FuncDict(dp).all()) {
          if (fi.url.includes(args["url_contains"])) {
            const cand = findScriptFile(jscallDir, fi);
            if (cand) { target = cand; break; }
          }
        }
        if (target) break;
      }
      if (target === null && files.length === 1) target = files[0];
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
    throw new ToolError(`cannot resolve script (${files.length} candidates); call list_scripts first and pass sha256`);
  }

  const maxBytes = Math.min(
    args["max_bytes"] !== undefined ? args["max_bytes"] : 65536, 65536);
  const fullBuf = fs.readFileSync(target);
  let paddingBytes = 0;
  while (paddingBytes < fullBuf.length) {
    const b = fullBuf[paddingBytes];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) paddingBytes++;
    else break;
  }
  const sha = path.basename(target).replace(/^(script|eval)_/, "").split("_")[0];

  // 1) around_col: { line, col, radius } — single-call line:col snippet extraction
  const around = args["around_col"] as { line?: number; col?: number; radius?: number } | undefined;
  if (around && typeof around === "object" && around.line !== undefined && around.col !== undefined) {
    const fullText = fullBuf.toString("utf8");
    const allLines = fullText.split("\n");
    const ln = Math.min(Math.max(1, Number(around.line) || 1), allLines.length);
    const lineStr = allLines[ln - 1] || "";
    const col0 = Math.max(0, (Number(around.col) || 1) - 1);
    const radius = Math.min(Math.max(Number(around.radius) || 240, 20), Math.floor(maxBytes / 2));
    const startCol = Math.max(0, col0 - radius);
    const endCol = Math.min(lineStr.length, col0 + radius);
    return makeResult({
      file: target,
      sha256: sha,
      bytes: fullBuf.length,
      padding_bytes: paddingBytes,
      effective_bytes: fullBuf.length - paddingBytes,
      total_lines: allLines.length,
      line: ln,
      line_length: lineStr.length,
      col: col0 + 1,
      col_range: [startCol + 1, endCol],
      snippet: lineStr.slice(startCol, endCol),
      marker_offset_in_snippet: col0 - startCol,
    }, { traceRoot: s.trace_root, toolName: "get_script_source" });
  }

  // 2) byte_range: [start, end] — direct 0-based byte slice for minified single-line scripts
  const byteRng = args["byte_range"];
  if (Array.isArray(byteRng) && byteRng.length >= 2) {
    const baseBuf = args["trim_leading_whitespace"] ? fullBuf.subarray(paddingBytes) : fullBuf;
    const start = Math.max(0, parseInt(String(byteRng[0]), 10) || 0);
    const reqEnd = Math.max(start, parseInt(String(byteRng[1]), 10) || (start + maxBytes));
    const clampedEnd = Math.min(baseBuf.length, start + Math.min(reqEnd - start, maxBytes));
    const text = baseBuf.subarray(start, clampedEnd).toString("utf8");
    return makeResult({
      file: target,
      sha256: sha,
      bytes: fullBuf.length,
      padding_bytes: paddingBytes,
      effective_bytes: fullBuf.length - paddingBytes,
      leading_whitespace_trimmed_bytes: args["trim_leading_whitespace"] ? paddingBytes : 0,
      byte_range: [start, clampedEnd],
      truncated: clampedEnd < Math.min(reqEnd, baseBuf.length),
      text,
    }, { traceRoot: s.trace_root, toolName: "get_script_source" });
  }

  // 3) Standard line_range mode
  const leadingTrimmedBytes = args["trim_leading_whitespace"] ? paddingBytes : 0;
  const sliceBuf = args["trim_leading_whitespace"] ? fullBuf.subarray(paddingBytes) : fullBuf;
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
    sha256: sha,
    bytes: fullBuf.length,
    padding_bytes: paddingBytes,
    effective_bytes: fullBuf.length - paddingBytes,
    leading_whitespace_trimmed_bytes: leadingTrimmedBytes,
    total_lines: totalLines,
    line_range: rngDesc,
    truncated,
    lines: lines.map((ln, i) => ({ n: rngDesc![0] + i, text: ln })),
  }, { traceRoot: s.trace_root, toolName: "get_script_source" });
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
        description: "func name/url/kind substring; keep hit subtrees + paths to them (echoes filtered_roots/total_roots)",
      },
      roots_only: {
        type: "boolean",
        default: false,
        description: "return only root-call timeline (call_id/ts_ms/duration_us/func/effects/flows) instead of full tree",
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
  if (args["roots_only"]) {
    const res = ct.listRootCalls(fsSet, {
      pid,
      min_duration_us: Math.max(intOr(args["min_duration_us"], 0), 0),
      focus: args["focus"] || null,
      limit: Math.min(Math.max(intOr(args["max_nodes"], 200), 1), 500),
      include_scheduled_by: false,
    });
    return makeResult({
      session_id: s.session_id,
      trace_root: s.trace_root,
      roots_only: true,
      ...res,
    }, { traceRoot: s.trace_root, toolName: "get_call_tree_roots" });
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
    }, { traceRoot: s.trace_root, toolName: "get_call_tree" });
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
      "get_call_tree(focus=…, root_call_id=…, roots_only=true, max_depth/max_nodes) to widen"),
  }, { traceRoot: s.trace_root, toolName: "get_call_tree" });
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
  "(script_<sha>.js around dict line), children summary, optional backward " +
  "ancestor chain (direction='ancestors'|'both' or shorthand ancestors=N), " +
  "attached exception_throw events (include_exceptions=true), " +
  "and all DOM/network records attached via origin_call_id.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      call_id: { type: "integer" },
      direction: {
        type: "string",
        enum: ["children", "ancestors", "both"],
        default: "children",
        description: "'children' (default), 'ancestors' (backward call-stack trace to nearest Scripted fun_calls), or 'both'",
      },
      ancestors: {
        type: "integer",
        maximum: 100,
        description: "shorthand: include up to N ancestor calls (automatically sets direction='both' if direction is omitted)",
      },
      max_ancestors: { type: "integer", default: 20, maximum: 100 },
      include_exceptions: {
        type: "boolean",
        default: true,
        description: "attach exception_throw events triggered inside this call (default true)",
      },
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
  const ancestorsShorthand = typeof args["ancestors"] === "number" && args["ancestors"] > 0
    ? Math.min(args["ancestors"], 100)
    : null;
  const direction = (args["direction"] as "children" | "ancestors" | "both")
    || (ancestorsShorthand !== null ? "both" : "children");
  const maxAncestors = ancestorsShorthand !== null
    ? ancestorsShorthand
    : Math.min(Math.max(intOr(args["max_ancestors"], 20), 1), 100);
  const d = ct.callDetail(fsSet, pid, callId, nCtx, { direction, maxAncestors });
  if (d === null) {
    throw new ToolError(
      `call (pid=${pid}, call_id=${callId}) not found; use get_call_tree to list call_ids`);
  }
  const includeExceptions = args["include_exceptions"] !== undefined ? !!args["include_exceptions"] : true;
  if (includeExceptions) {
    const jscallFile = path.join(s.trace_root, "jscall", `trace_jscall_process_${pid}.jsonl`);
    if (fs.existsSync(jscallFile)) {
      const excs: Rec[] = [];
      streamLines(jscallFile, (line) => {
        if (!line.includes('"exception_throw"')) return;
        const rec = jsonlDec.parseLine(line);
        if (!rec || rec["type"] !== "exception_throw") return;
        if (rec["origin_call_id"] === callId) {
          excs.push(rec);
          if (excs.length >= 20) return false;
        }
      });
      if (excs.length > 0) (d as Rec)["exceptions"] = excs;
    }
  }
  return makeResult({ session_id: s.session_id, ...d }, { traceRoot: s.trace_root, toolName: "get_call_detail" });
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
