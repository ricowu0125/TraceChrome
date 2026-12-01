/** 高阶聚合与诊断 tools（fix_plan.md P0-1, P0-2, P1-1, P1-3, P1-5, P2-1, P2-2, P2-3）：
 * - get_api_footprint: 按 realm 输出宿主 API 调用面（<50KB 覆盖整 realm）
 * - list_scripts: 枚举 script/eval/worker/wasm/html 资产 + padding_bytes + eval 调用来源
 * - get_roots / get_root_causes: root 调用时间线与调度来源（scheduled_by）
 * - get_exceptions: 按签名去重的异常清单（含 caught/uncaught）
 * - diff_sessions: 跨会话脚本与资源版本 diff（<10KB）
 * - get_messages: postMessage 跨 realm 收发关联时间线
 * - snapshot_scripts: 一键导出当轮页面脚本/HTML/eval/wasm 资产到本地目录
 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import * as ct from "../decoders/calltree";
import * as hp from "../decoders/httpacket";
import { FuncDict } from "../decoders/dict";
import { loadContextRegistry, enrichRecordWithRealm, streamLines } from "../decoders/context";
import { collectLogFiles, globSync, pidFromFilename } from "../tailer";
import {
  ToolError, clampLimit, makeResult, tool, truncateText, TOOLS,
} from "./common";
import { getMgr, sessionOf } from "./control";

type Args = Record<string, any>;
type Rec = Record<string, unknown>;

// ============================================================================
// P0-1: get_api_footprint
// ============================================================================
tool(
  "get_api_footprint",
  "Server-side per-realm host API footprint from domtrace (run.jsonl). " +
  "Returns unique (interface, member, type) entries grouped by realm " +
  "(pid/context_id/realm_kind/execution_context_url/frame_url) with count, " +
  "first_seq, last_seq, sample_args, and sample_value. Compact (<50KB per realm).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      context_id: { type: "integer" },
      realm_kind: { type: "string", enum: ["window", "iframe", "worker", "about_blank"] },
      url_contains: { type: "string" },
      include_samples: { type: "boolean", default: false, description: "include sample_args/sample_value per API (default false for compact <50KB output)" },
      limit_per_realm: { type: "integer", default: 300, description: "max unique APIs per realm (capped at 500)" },
    },
  },
)(function getApiFootprint(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const runPath = path.join(s.trace_root, "run.jsonl");
  if (!fs.existsSync(runPath)) {
    throw new ToolError(`run.jsonl not found under ${s.trace_root}`);
  }
  const ctxReg = loadContextRegistry(s.trace_root);
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const wantCtx = args["context_id"] !== undefined && args["context_id"] !== null ? Number(args["context_id"]) : null;
  const wantKind = args["realm_kind"] ? String(args["realm_kind"]) : null;
  const urlContains = args["url_contains"] ? String(args["url_contains"]) : null;
  const includeSamples = !!args["include_samples"];
  const limitPerRealm = clampLimit(args["limit_per_realm"] ?? 300);

  interface ApiBucket {
    iface: string;
    member: string;
    type: string;
    count: number;
    first_seq: number | null;
    last_seq: number | null;
    sample_args?: unknown;
    sample_value?: unknown;
  }
  interface RealmBucket {
    pid: number;
    context_id: number;
    realm_kind: string;
    execution_context_url: string;
    frame_url: string;
    total_calls: number;
    apis: Map<string, ApiBucket>;
  }

  const realmMap = new Map<string, RealmBucket>();
  let totalRecords = 0;

  streamLines(runPath, (line) => {
    let rec: Rec;
    try {
      rec = JSON.parse(line) as Rec;
    } catch {
      return;
    }
    const rtype = String(rec["type"] || "");
    if (!rtype || rtype === "trace_init" || rtype === "context_init") return;
    const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
    const cid = typeof rec["context_id"] === "number" ? rec["context_id"] : 0;
    if (wantPid !== null && pid !== wantPid) return;
    if (wantCtx !== null && cid !== wantCtx) return;

    const info = ctxReg.inferForRecord(rec);
    if (wantKind && info.realm_kind !== wantKind) return;
    if (urlContains) {
      const hay = `${info.execution_context_url} ${info.frame_url}`;
      if (!hay.includes(urlContains)) return;
    }

    totalRecords += 1;
    const realmKey = `${pid}:${cid}:${info.realm_kind}:${info.execution_context_url}`;
    let rb = realmMap.get(realmKey);
    if (!rb) {
      rb = {
        pid,
        context_id: cid,
        realm_kind: info.realm_kind,
        execution_context_url: info.execution_context_url,
        frame_url: info.frame_url,
        total_calls: 0,
        apis: new Map(),
      };
      realmMap.set(realmKey, rb);
    }
    rb.total_calls += 1;

    const iface = String(rec["interface"] || "");
    const member = String(rec["member"] || "");
    const apiKey = `${iface}\x1f${member}\x1f${rtype}`;
    const seq = typeof rec["seq"] === "number" ? rec["seq"] : null;
    let ab = rb.apis.get(apiKey);
    if (!ab) {
      ab = {
        iface,
        member,
        type: rtype,
        count: 0,
        first_seq: seq,
        last_seq: seq,
      };
      if (includeSamples) {
        if (rec["args"] !== undefined && (!Array.isArray(rec["args"]) || rec["args"].length > 0)) {
          ab.sample_args = truncateText(JSON.stringify(rec["args"]), 48);
        }
        if (rec["value"] !== undefined && rec["value"] !== "undefined") {
          ab.sample_value = truncateText(
            typeof rec["value"] === "string" ? rec["value"] : JSON.stringify(rec["value"]),
            48,
          );
        }
      }
      rb.apis.set(apiKey, ab);
    }
    ab.count += 1;
    if (seq !== null) {
      if (ab.first_seq === null || seq < ab.first_seq) ab.first_seq = seq;
      if (ab.last_seq === null || seq > ab.last_seq) ab.last_seq = seq;
    }
  });

  const realms = [...realmMap.values()]
    .sort((a, b) => b.total_calls - a.total_calls)
    .map((rb) => {
      const sortedApis = [...rb.apis.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, limitPerRealm)
        .map((ab) => {
          const o: Rec = {
            interface: ab.iface,
            member: ab.member,
            type: ab.type,
            count: ab.count,
            first_seq: ab.first_seq,
            last_seq: ab.last_seq,
          };
          if (ab.sample_args !== undefined) o["sample_args"] = ab.sample_args;
          if (ab.sample_value !== undefined) o["sample_value"] = ab.sample_value;
          return o;
        });
      return {
        pid: rb.pid,
        context_id: rb.context_id,
        realm_kind: rb.realm_kind,
        execution_context_url: rb.execution_context_url,
        frame_url: rb.frame_url,
        total_calls: rb.total_calls,
        unique_apis: rb.apis.size,
        truncated: rb.apis.size > sortedApis.length,
        apis: sortedApis,
      };
    });

  return makeResult({
    session_id: s.session_id,
    total_records: totalRecords,
    realm_count: realms.length,
    realms,
  }, { traceRoot: s.trace_root, toolName: "get_api_footprint" });
});

// ============================================================================
// P0-2: list_scripts
// ============================================================================
function inspectSourceLayout(filePath: string): {
  size: number;
  padding_bytes: number;
  effective_bytes: number;
  line_count: number;
  max_line_len: number;
  line_lens_sample: number[];
  preview: string;
} {
  const buf = fs.readFileSync(filePath);
  const size = buf.length;
  let padding = 0;
  while (padding < size) {
    const b = buf[padding];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) padding++;
    else break;
  }
  let lineCount = 1;
  let maxLineLen = 0;
  let curLen = 0;
  const lineLens: number[] = [];
  for (let i = 0; i < size; i++) {
    if (buf[i] === 0x0a) {
      if (curLen > maxLineLen) maxLineLen = curLen;
      if (lineLens.length < 10) lineLens.push(curLen);
      lineCount += 1;
      curLen = 0;
    } else {
      curLen += 1;
    }
  }
  if (curLen > maxLineLen) maxLineLen = curLen;
  if (lineLens.length < 10) lineLens.push(curLen);
  const preview = buf.subarray(padding, Math.min(size, padding + 140)).toString("utf8").replace(/\s+/g, " ").trim();
  return {
    size,
    padding_bytes: padding,
    effective_bytes: size - padding,
    line_count: lineCount,
    max_line_len: maxLineLen,
    line_lens_sample: lineLens,
    preview,
  };
}

tool(
  "list_scripts",
  "List all captured script/eval/worker/wasm/html sources in the session with " +
  "sha256, size, padding_bytes, effective_bytes, line_count, max_line_len, " +
  "func_id_range, and eval trigger call_id/pid/ts. Avoids manual directory scans.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      kind: { type: "string", enum: ["script", "eval", "worker", "wasm", "html"] },
      url_contains: { type: "string" },
      pid: { type: "integer" },
      limit: { type: "integer", default: 100 },
    },
  },
)(function listScripts(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const wantKind = args["kind"] ? String(args["kind"]) : null;
  const urlContains = args["url_contains"] ? String(args["url_contains"]) : null;
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const limit = clampLimit(args["limit"] ?? 100);
  const jscallDir = path.join(s.trace_root, "jscall");
  const ctxReg = loadContextRegistry(s.trace_root);

  // 1. Collect dict url -> { pid, func_id_min, func_id_max, count }
  const dictByUrl = new Map<string, { pids: Set<number>; minId: number; maxId: number; count: number }>();
  if (fs.existsSync(jscallDir)) {
    for (const dp of globSync(path.join(jscallDir, "*.dict.jsonl")).sort()) {
      const fpid = pidFromFilename(dp.replace(".dict.jsonl", ".jsonl"), "jscall") || 0;
      const fd = new FuncDict(dp);
      for (const fi of fd.all()) {
        if (!fi.url) continue;
        let entry = dictByUrl.get(fi.url);
        if (!entry) {
          entry = { pids: new Set(), minId: fi.func_id, maxId: fi.func_id, count: 0 };
          dictByUrl.set(fi.url, entry);
        }
        if (fpid) entry.pids.add(fpid);
        if (fi.func_id < entry.minId) entry.minId = fi.func_id;
        if (fi.func_id > entry.maxId) entry.maxId = fi.func_id;
        entry.count += 1;
      }
    }
  }

  // 2. Collect eval_call metadata keyed by sha256
  const evalMetaBySha = new Map<string, {
    count: number;
    first_ts: number;
    last_ts: number;
    pid: number;
    call_id: number;
    context_id: number;
    execution_context_url: string;
    realm_kind: string;
    trimmed_code: string;
  }>();
  for (const jp of collectLogFiles(s.trace_root, "jscall")) {
    streamLines(jp, (line) => {
      if (!line.includes('"eval_call"')) return;
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      if (rec["type"] !== "eval_call") return;
      const sha = String(rec["sha256"] || "");
      if (!sha) return;
      const ts = typeof rec["ts"] === "number" ? rec["ts"] : 0;
      const prev = evalMetaBySha.get(sha);
      if (!prev) {
        const info = ctxReg.inferForRecord(rec);
        evalMetaBySha.set(sha, {
          count: 1,
          first_ts: ts,
          last_ts: ts,
          pid: typeof rec["pid"] === "number" ? rec["pid"] : 0,
          call_id: typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0,
          context_id: typeof rec["context_id"] === "number" ? rec["context_id"] : 0,
          execution_context_url: info.execution_context_url,
          realm_kind: info.realm_kind,
          trimmed_code: String(rec["trimmed_code"] || "").slice(0, 140),
        });
      } else {
        prev.count += 1;
        if (ts > 0 && (prev.first_ts === 0 || ts < prev.first_ts)) prev.first_ts = ts;
        if (ts > prev.last_ts) prev.last_ts = ts;
      }
    });
  }

  // Build http_packet responseSha256 -> url map for matching script_<sha>.js to URLs
  const httpUrlBySha = new Map<string, { url: string; contentType: string; ts: number; pid: number }>();
  if (hp.hasHttpPacket(s.trace_root)) {
    for (const r of hp.readIndex(s.trace_root)) {
      const sha = String(r["responseSha256"] || "");
      const u = String(r["url"] || "");
      const ctStr = String(r["contentType"] || "");
      if (sha && u && !httpUrlBySha.has(sha)) {
        httpUrlBySha.set(sha, {
          url: u,
          contentType: ctStr,
          ts: typeof r["startMs"] === "number" ? r["startMs"] : 0,
          pid: typeof r["originPid"] === "number" ? r["originPid"] : 0,
        });
      }
    }
  }

  const items: Rec[] = [];

  // 3. jscall/script_*.js & eval_*.js
  if (fs.existsSync(jscallDir)) {
    const jsFiles = [
      ...globSync(path.join(jscallDir, "script_*.js")),
      ...globSync(path.join(jscallDir, "eval_*.js")),
    ].sort();
    for (const f of jsFiles) {
      const bn = path.basename(f);
      const isEval = bn.startsWith("eval_");
      const sha = bn.replace(/^(script|eval)_/, "").split("_")[0];
      const evalMeta = isEval ? evalMetaBySha.get(sha) : undefined;
      const httpMeta = httpUrlBySha.get(sha);

      let url = evalMeta?.execution_context_url || httpMeta?.url || "";
      let itemKind: "script" | "eval" | "worker" = isEval ? "eval" : "script";
      if (!isEval && url.startsWith("blob:")) itemKind = "worker";

      const dictHit = url ? dictByUrl.get(url) : undefined;
      const pids = new Set<number>();
      if (evalMeta?.pid) pids.add(evalMeta.pid);
      if (httpMeta?.pid) pids.add(httpMeta.pid);
      if (dictHit) for (const p of dictHit.pids) pids.add(p);

      if (wantKind && itemKind !== wantKind) continue;
      if (wantPid !== null && pids.size > 0 && !pids.has(wantPid)) continue;
      if (urlContains && !url.includes(urlContains) && !bn.includes(urlContains)) continue;

      const layout = inspectSourceLayout(f);
      const row: Rec = {
        kind: itemKind,
        file: bn,
        sha256: sha,
        url,
        size: layout.size,
        padding_bytes: layout.padding_bytes,
        effective_bytes: layout.effective_bytes,
        line_count: layout.line_count,
        max_line_len: layout.max_line_len,
        line_lens: layout.line_lens_sample,
        pids: [...pids].sort((a, b) => a - b),
        preview: evalMeta?.trimmed_code || layout.preview,
      };
      if (dictHit) {
        row["func_id_range"] = [dictHit.minId, dictHit.maxId];
        row["func_count"] = dictHit.count;
      }
      if (evalMeta) {
        row["ts"] = evalMeta.first_ts;
        row["eval_count"] = evalMeta.count;
        row["call_id"] = evalMeta.call_id;
        row["realm_kind"] = evalMeta.realm_kind;
      } else if (httpMeta?.ts) {
        row["ts"] = httpMeta.ts;
      }
      items.push(row);
    }
  }

  // 4. wasm/*.wasm
  const wasmDir = path.join(s.trace_root, "wasm");
  if ((!wantKind || wantKind === "wasm") && fs.existsSync(wasmDir)) {
    for (const wf of globSync(path.join(wasmDir, "*.wasm")).sort()) {
      const bn = path.basename(wf);
      const sha = bn.replace(/^wasm_/, "").split("_")[0];
      if (urlContains && !bn.includes(urlContains)) continue;
      const st = fs.statSync(wf);
      items.push({
        kind: "wasm",
        file: bn,
        sha256: sha,
        url: "",
        size: st.size,
        padding_bytes: 0,
        effective_bytes: st.size,
        pids: [],
      });
    }
  }

  // 5. http_packet HTML documents (and worker/script resources not already listed)
  if ((!wantKind || wantKind === "html" || wantKind === "worker") && hp.hasHttpPacket(s.trace_root)) {
    const seenSha = new Set(items.map((x) => String(x["sha256"] || "")));
    for (const r of hp.readIndex(s.trace_root)) {
      const ctStr = String(r["contentType"] || "").toLowerCase();
      const u = String(r["url"] || "");
      const isHtml = ctStr.includes("text/html");
      const isWorker = u.startsWith("blob:") || ctStr.includes("javascript");
      if (!isHtml && !isWorker) continue;
      const itemKind = isHtml ? "html" : (u.startsWith("blob:") ? "worker" : "script");
      if (wantKind && itemKind !== wantKind) continue;
      const sha = String(r["responseSha256"] || "");
      if (sha && seenSha.has(sha) && itemKind !== "html") continue;
      const pid = typeof r["originPid"] === "number" ? r["originPid"] : 0;
      if (wantPid !== null && pid !== wantPid) continue;
      if (urlContains && !u.includes(urlContains)) continue;
      items.push({
        kind: itemKind,
        request_key: r["requestId"],
        file: r["file"],
        sha256: sha || null,
        url: u,
        size: r["bytes"] ?? r["responseBytes"] ?? null,
        ts: r["startMs"] ?? null,
        pids: pid ? [pid] : [],
        content_type: r["contentType"],
      });
    }
  }

  // Also summarize eval padding waste
  const evalItems = items.filter((x) => x["kind"] === "eval");
  const totalEvalPadding = evalItems.reduce((acc, x) => acc + (Number(x["padding_bytes"]) || 0), 0);
  const page = items.slice(0, limit);

  return makeResult({
    session_id: s.session_id,
    total: items.length,
    returned: page.length,
    truncated: items.length > page.length,
    eval_summary: {
      eval_files: evalItems.length,
      total_padding_bytes: totalEvalPadding,
    },
    scripts: page,
  }, { traceRoot: s.trace_root, toolName: "list_scripts" });
});

// ============================================================================
// P1-1 & P1-3: get_roots & get_root_causes
// ============================================================================
tool(
  "get_roots",
  "List root JS calls (parent_call_id=0) in chronological timeline with " +
  "call_id, ts_ms, duration_us, func, effects_count, flows_count, and optional scheduled_by.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      time_range: { type: "array", items: { type: "integer" }, description: "[start_ts_ms, end_ts_ms]" },
      min_duration_us: { type: "integer", default: 0 },
      focus: { type: "string" },
      include_scheduled_by: { type: "boolean", default: false },
      limit: { type: "integer", default: 100 },
    },
  },
)(function getRoots(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const fsSet = ct.buildForest(s.trace_root);
  if (fsSet.forests.size === 0) {
    throw new ToolError(`no jscall trace under ${s.trace_root}`);
  }
  const pid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  if (pid !== null && !fsSet.forests.has(pid)) {
    throw new ToolError(`pid ${pid} has no jscall forest; known: ${[...fsSet.forests.keys()]}`);
  }
  const tr = Array.isArray(args["time_range"]) && args["time_range"].length >= 2
    ? [Number(args["time_range"][0]), Number(args["time_range"][1])] as [number, number]
    : null;
  const res = ct.listRootCalls(fsSet, {
    pid,
    time_range: tr,
    min_duration_us: Number(args["min_duration_us"]) || 0,
    focus: args["focus"] || null,
    include_scheduled_by: !!args["include_scheduled_by"],
    limit: clampLimit(args["limit"] ?? 100),
  });
  return makeResult({ session_id: s.session_id, ...res }, { traceRoot: s.trace_root, toolName: "get_roots" });
});

tool(
  "get_root_causes",
  "List root calls in a pid/time_range together with their inferred scheduling " +
  "origin scheduled_by ({kind:'timeout'|'interval'|'event'|'microtask'|'raf'|'script', call_id, delay_ms, event_type, url, line, col}).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      time_range: { type: "array", items: { type: "integer" }, description: "[start_ts_ms, end_ts_ms]" },
      min_duration_us: { type: "integer", default: 0 },
      focus: { type: "string" },
      limit: { type: "integer", default: 100 },
    },
  },
)(function getRootCauses(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const fsSet = ct.buildForest(s.trace_root);
  if (fsSet.forests.size === 0) {
    throw new ToolError(`no jscall trace under ${s.trace_root}`);
  }
  const pid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  if (pid !== null && !fsSet.forests.has(pid)) {
    throw new ToolError(`pid ${pid} has no jscall forest; known: ${[...fsSet.forests.keys()]}`);
  }
  const tr = Array.isArray(args["time_range"]) && args["time_range"].length >= 2
    ? [Number(args["time_range"][0]), Number(args["time_range"][1])] as [number, number]
    : null;
  const res = ct.listRootCalls(fsSet, {
    pid,
    time_range: tr,
    min_duration_us: Number(args["min_duration_us"]) || 0,
    focus: args["focus"] || null,
    include_scheduled_by: true,
    limit: clampLimit(args["limit"] ?? 100),
  });
  return makeResult({ session_id: s.session_id, ...res }, { traceRoot: s.trace_root, toolName: "get_root_causes" });
});

// ============================================================================
// P1-5: get_exceptions
// ============================================================================
tool(
  "get_exceptions",
  "Dedicated exception query across jscall logs (exception_throw + throwing eval/reflect). " +
  "Supports filtering by pid, caught/uncaught, message_contains, script_url, and " +
  "signature deduplication (dedupe=true default) with count/first_ts/last_ts.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      caught: { type: "boolean", description: "if true, only caught exceptions; if false, only uncaught" },
      uncaught: { type: "boolean", description: "if true, only uncaught exceptions" },
      message_contains: { type: "string" },
      script_url: { type: "string" },
      dedupe: { type: "boolean", default: true },
      limit: { type: "integer", default: 100 },
    },
  },
)(function getExceptions(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const jscallFiles = collectLogFiles(s.trace_root, "jscall");
  if (jscallFiles.length === 0) {
    throw new ToolError(`no jscall logs under ${s.trace_root}`);
  }
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const wantCaught = args["caught"] !== undefined ? !!args["caught"]
    : (args["uncaught"] === true ? false : null);
  const msgContains = args["message_contains"] ? String(args["message_contains"]) : null;
  const scriptUrl = args["script_url"] ? String(args["script_url"]) : null;
  const dedupe = args["dedupe"] !== undefined ? !!args["dedupe"] : true;
  const limit = clampLimit(args["limit"] ?? 100);
  const ctxReg = loadContextRegistry(s.trace_root);

  interface ExcGroup {
    count: number;
    first_ts: number;
    last_ts: number;
    caught: boolean;
    name: string;
    message: string;
    script: string;
    line: number;
    col: number;
    stack: unknown;
    call_id: number;
    pid: number;
    execution_context_url: string;
    realm_kind: string;
  }

  const groups = new Map<string, ExcGroup>();
  const rawList: ExcGroup[] = [];
  let totalMatched = 0;

  for (const jp of jscallFiles) {
    if (wantPid !== null) {
      const fpid = pidFromFilename(jp, "jscall");
      if (fpid !== null && fpid !== wantPid) continue;
    }
    streamLines(jp, (line) => {
      if (!line.includes('"exception_throw"')) return;
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      if (rec["type"] !== "exception_throw") return;
      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      if (wantPid !== null && pid !== wantPid) return;
      const isCaught = !!rec["caught"];
      if (wantCaught !== null && isCaught !== wantCaught) return;

      const name = String(rec["error_name"] || rec["exception_name"] || "Error");
      const message = String(rec["message"] || rec["exception_message"] || "");
      if (msgContains && !message.includes(msgContains) && !name.includes(msgContains)) return;

      const stack = Array.isArray(rec["stack"]) ? rec["stack"] as Rec[] : [];
      // Pick first frame with non-empty file for script attribution
      const firstFileFrame = stack.find((fr) => fr && typeof fr === "object" && String(fr["file"] || "").length > 0)
        || (stack[0] as Rec | undefined);
      const script = firstFileFrame ? String(firstFileFrame["file"] || "") : "";
      const lineNo = firstFileFrame && typeof firstFileFrame["line"] === "number" ? firstFileFrame["line"] : 0;
      const colNo = firstFileFrame && typeof firstFileFrame["col"] === "number" ? firstFileFrame["col"] : 0;

      if (scriptUrl && !script.includes(scriptUrl)) {
        const anyMatch = stack.some((fr) => fr && typeof fr === "object" && String(fr["file"] || "").includes(scriptUrl));
        if (!anyMatch) return;
      }

      totalMatched += 1;
      const ts = typeof rec["ts"] === "number" ? rec["ts"] : 0;
      const info = ctxReg.inferForRecord(rec);
      const item: ExcGroup = {
        count: 1,
        first_ts: ts,
        last_ts: ts,
        caught: isCaught,
        name,
        message,
        script,
        line: lineNo,
        col: colNo,
        stack: stack.slice(0, 3).map((fr) => ({
          func: fr["func"] || "",
          file: truncateText(String(fr["file"] || ""), 80),
          line: fr["line"] ?? 0,
          col: fr["col"] ?? 0,
        })),
        call_id: typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0,
        pid,
        execution_context_url: info.execution_context_url,
        realm_kind: info.realm_kind,
      };

      if (dedupe) {
        const sig = `${isCaught}|${name}|${message}|${script}|${lineNo}|${colNo}`;
        const prev = groups.get(sig);
        if (!prev) {
          groups.set(sig, item);
        } else {
          prev.count += 1;
          if (ts > 0 && (prev.first_ts === 0 || ts < prev.first_ts)) prev.first_ts = ts;
          if (ts > prev.last_ts) prev.last_ts = ts;
        }
      } else if (rawList.length < limit) {
        rawList.push(item);
      }
    });
  }

  const out = dedupe
    ? [...groups.values()].sort((a, b) => b.count - a.count).slice(0, limit)
    : rawList;

  return makeResult({
    session_id: s.session_id,
    dedupe,
    total_matched: totalMatched,
    unique_signatures: dedupe ? groups.size : totalMatched,
    returned: out.length,
    truncated: dedupe ? groups.size > out.length : totalMatched > out.length,
    exceptions: out,
  }, { traceRoot: s.trace_root, toolName: "get_exceptions" });
});

// ============================================================================
// P2-1: diff_sessions
// ============================================================================
function normalizeUrlKey(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    // Strip volatile query values (keep param keys sorted) so ray/timestamp/nonce versions align
    const keys = [...new Set([...u.searchParams.keys()])].sort();
    const pathNorm = u.pathname
      .replace(/\/[0-9a-f]{16,}/gi, "/<hex>")
      .replace(/\/[0-9]{10,}:[0-9]{10,}:[^/]+/g, "/<token>");
    return `${u.origin}${pathNorm}${keys.length > 0 ? "?" + keys.join("&") : ""}`;
  } catch {
    return rawUrl;
  }
}

function collectSessionResources(traceRoot: string): Map<string, { url: string; sha: string; size: number | null; kind: string }> {
  const map = new Map<string, { url: string; sha: string; size: number | null; kind: string }>();
  if (hp.hasHttpPacket(traceRoot)) {
    for (const r of hp.readIndex(traceRoot)) {
      const u = String(r["url"] || "");
      const sha = String(r["responseSha256"] || "");
      if (!u || !sha) continue;
      const key = normalizeUrlKey(u);
      const size = typeof r["bytes"] === "number" ? r["bytes"]
        : (typeof r["responseBytes"] === "number" ? r["responseBytes"] : null);
      const ctStr = String(r["contentType"] || "");
      map.set(key, { url: u, sha, size, kind: ctStr || "http" });
    }
  }
  // Include jscall dict/script_ files by normalized URL if not in http_packet
  const jscallDir = path.join(traceRoot, "jscall");
  if (fs.existsSync(jscallDir)) {
    for (const f of globSync(path.join(jscallDir, "script_*.js")).sort()) {
      const bn = path.basename(f);
      const sha = bn.replace(/^script_/, "").split("_")[0];
      const st = fs.statSync(f);
      const key = `jscall:script:${sha.slice(0, 12)}`;
      if (![...map.values()].some((v) => v.sha === sha)) {
        map.set(key, { url: bn, sha, size: st.size, kind: "script" });
      }
    }
  }
  return map;
}

tool(
  "diff_sessions",
  "Compare two sessions by normalized URL to identify changed, added, and removed " +
  "scripts/HTML/resources (shaA vs shaB, sizeA vs sizeB). Compact output (<10KB).",
  {
    type: "object",
    properties: {
      session_a: { type: "string", description: "first session_id" },
      session_b: { type: "string", description: "second session_id" },
      url_contains: { type: "string" },
      include_unchanged: { type: "boolean", default: false },
    },
    required: ["session_a", "session_b"],
  },
)(function diffSessions(this: void, args: Args, mgr?: any): Rec {
  const m = mgr || getMgr();
  const sA = sessionOf({ session_id: args["session_a"] }, m);
  const sB = sessionOf({ session_id: args["session_b"] }, m);
  const urlContains = args["url_contains"] ? String(args["url_contains"]) : null;
  const includeUnchanged = !!args["include_unchanged"];

  const mapA = collectSessionResources(sA.trace_root);
  const mapB = collectSessionResources(sB.trace_root);
  const allKeys = new Set([...mapA.keys(), ...mapB.keys()]);

  const changed: Rec[] = [];
  const added: Rec[] = [];
  const removed: Rec[] = [];
  const unchanged: Rec[] = [];

  for (const key of [...allKeys].sort()) {
    const a = mapA.get(key);
    const b = mapB.get(key);
    if (urlContains && !key.includes(urlContains) &&
        !(a?.url.includes(urlContains)) && !(b?.url.includes(urlContains))) {
      continue;
    }
    if (a && b) {
      if (a.sha !== b.sha || a.size !== b.size) {
        changed.push({
          url: key,
          sha_a: a.sha.slice(0, 16),
          sha_b: b.sha.slice(0, 16),
          size_a: a.size,
          size_b: b.size,
        });
      } else if (includeUnchanged) {
        unchanged.push({
          url: key,
          sha: a.sha.slice(0, 16),
          size: a.size,
        });
      }
    } else if (b && !a) {
      added.push({ url: key, sha_b: b.sha.slice(0, 16), size_b: b.size });
    } else if (a && !b) {
      removed.push({ url: key, sha_a: a.sha.slice(0, 16), size_a: a.size });
    }
  }

  return makeResult({
    session_a: sA.session_id,
    session_b: sB.session_id,
    summary: {
      changed: changed.length,
      added: added.length,
      removed: removed.length,
      unchanged: allKeys.size - changed.length - added.length - removed.length,
    },
    changed: changed.slice(0, 80),
    added: added.slice(0, 50),
    removed: removed.slice(0, 50),
    ...(includeUnchanged ? { unchanged: unchanged.slice(0, 50) } : {}),
  }, { traceRoot: sB.trace_root, toolName: "diff_sessions" });
});

// ============================================================================
// P2-2: get_messages (postMessage cross-realm correlation)
// ============================================================================
tool(
  "get_messages",
  "Cross-realm postMessage / MessageEvent timeline correlating Window/Worker/" +
  "MessagePort/BroadcastChannel postMessage calls in domtrace with message " +
  "event deliveries in event logs (from_context, to_context, target_origin, data_type).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      time_range: { type: "array", items: { type: "integer" }, description: "[start_ts_ms, end_ts_ms]" },
      limit: { type: "integer", default: 100 },
    },
  },
)(function getMessages(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const tr = Array.isArray(args["time_range"]) && args["time_range"].length >= 2
    ? [Number(args["time_range"][0]), Number(args["time_range"][1])] as [number, number]
    : null;
  const limit = clampLimit(args["limit"] ?? 100);
  const ctxReg = loadContextRegistry(s.trace_root);

  const sends: Rec[] = [];
  const receives: Rec[] = [];

  // 1. Collect postMessage calls from run.jsonl
  const runPath = path.join(s.trace_root, "run.jsonl");
  if (fs.existsSync(runPath)) {
    streamLines(runPath, (line) => {
      if (!line.includes('"postMessage"')) return;
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      if (rec["member"] !== "postMessage") return;
      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      if (wantPid !== null && pid !== wantPid) return;
      const ts = typeof rec["ts"] === "number" ? rec["ts"] : 0;
      if (tr && (ts < tr[0] || ts > tr[1])) return;

      const info = ctxReg.inferForRecord(rec);
      const callArgs = Array.isArray(rec["args"]) ? rec["args"] : [];
      const payload = callArgs[0];
      const targetOrigin = typeof callArgs[1] === "string" ? callArgs[1] : null;
      const dataType = payload === null ? "null" : Array.isArray(payload) ? "array" : typeof payload;

      sends.push({
        ts,
        seq: rec["seq"],
        direction: "send",
        channel: String(rec["interface"] || "Window"),
        pid,
        origin_call_id: rec["origin_call_id"] ?? 0,
        from_context: {
          pid,
          context_id: rec["context_id"] ?? 0,
          realm_kind: info.realm_kind,
          url: info.execution_context_url,
        },
        target_origin: targetOrigin,
        data_type: dataType,
        data_preview: truncateText(typeof payload === "string" ? payload : JSON.stringify(payload), 140),
      });
    });
  }

  // 2. Collect message event deliveries from event/*.jsonl
  for (const ep of collectLogFiles(s.trace_root, "event")) {
    streamLines(ep, (line) => {
      if (!line.includes('"message"')) return;
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      if (rec["eventType"] !== "message") return;
      if (rec["kind"] === "listener_add" || rec["type"] === "eventListenerAdds") return;
      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      if (wantPid !== null && pid !== wantPid) return;
      const ts = typeof rec["ts"] === "number" ? rec["ts"] : 0;
      if (tr && (ts < tr[0] || ts > tr[1])) return;

      const info = ctxReg.inferForRecord(rec);
      const payload = (rec["payload"] || {}) as Rec;
      const tgt = (rec["target"] || rec["listenerTarget"] || {}) as Rec;
      receives.push({
        ts,
        seq: rec["seq"],
        direction: "receive",
        event_kind: rec["kind"] || rec["type"],
        pid,
        origin_call_id: rec["origin_call_id"] ?? 0,
        to_context: {
          pid,
          realm_kind: info.realm_kind,
          url: info.execution_context_url,
          target_interface: tgt["interface"] || "",
        },
        data_bytes: payload["dataBytes"] ?? null,
        last_event_id: payload["lastEventId"] ?? "",
        is_trusted: rec["isTrusted"] ?? payload["isTrusted"] ?? null,
      });
    });
  }

  // 3. Pair sends -> nearest receive within [0, 80ms]
  for (const snd of sends) {
    const tS = snd["ts"] as number;
    let best: Rec | null = null;
    let bestDelta = 81;
    for (const rcv of receives) {
      const d = (rcv["ts"] as number) - tS;
      if (d >= 0 && d < bestDelta) {
        bestDelta = d;
        best = rcv;
      }
    }
    if (best) {
      snd["to_context"] = best["to_context"];
      snd["matched_receive_seq"] = best["seq"];
      snd["delivery_latency_ms"] = bestDelta;
    }
  }

  const combined = [...sends, ...receives].sort(
    (a, b) => ((a["ts"] as number) || 0) - ((b["ts"] as number) || 0),
  );
  const page = combined.slice(0, limit);

  return makeResult({
    session_id: s.session_id,
    total_sends: sends.length,
    total_receives: receives.length,
    returned: page.length,
    truncated: combined.length > page.length,
    messages: page,
  }, { traceRoot: s.trace_root, toolName: "get_messages" });
});

// ============================================================================
// P2-3: snapshot_scripts
// ============================================================================
tool(
  "snapshot_scripts",
  "Export all captured scripts, HTML documents (decompressed), eval sources " +
  "(optionally stripping whitespace padding), and Wasm modules from the session " +
  "into a local directory and write manifest.json for offline analysis.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      out_dir: { type: "string", description: "target directory (default: <trace_root>/_snapshot)" },
      url_contains: { type: "string" },
      include_evals: { type: "boolean", default: true },
      trim_eval_padding: { type: "boolean", default: true },
    },
  },
)(function snapshotScripts(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const outDir = args["out_dir"]
    ? path.resolve(String(args["out_dir"]))
    : path.join(s.trace_root, "_snapshot");
  const urlContains = args["url_contains"] ? String(args["url_contains"]) : null;
  const includeEvals = args["include_evals"] !== undefined ? !!args["include_evals"] : true;
  const trimEvalPadding = args["trim_eval_padding"] !== undefined ? !!args["trim_eval_padding"] : true;

  fs.mkdirSync(outDir, { recursive: true });
  const items: Rec[] = [];
  let seqIdx = 0;

  const safeSlug = (u: string): string =>
    u.replace(/^https?:\/\//, "").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 64) || "resource";

  // 1. Export HTML & JS from http_packet (decompressed)
  if (hp.hasHttpPacket(s.trace_root)) {
    const httpDir = path.join(outDir, "http");
    fs.mkdirSync(httpDir, { recursive: true });
    for (const r of hp.readIndex(s.trace_root)) {
      const u = String(r["url"] || "");
      const ctStr = String(r["contentType"] || "").toLowerCase();
      const isHtml = ctStr.includes("html");
      const isJs = ctStr.includes("javascript") || ctStr.includes("ecmascript") || u.includes("orchestrate") || u.includes(".js");
      if (!isHtml && !isJs) continue;
      if (urlContains && !u.includes(urlContains)) continue;
      const pkt = hp.readPacket(s.trace_root, String(r["file"] || ""));
      if (!pkt) continue;
      const rb = (pkt["responseBody"] || {}) as Rec;
      const resolved = hp.resolveResponseBodyBuffer(pkt, rb);
      if (!resolved.buf || resolved.buf.length === 0) continue;
      seqIdx += 1;
      const ext = isHtml ? ".html" : ".js";
      const fname = `${String(seqIdx).padStart(3, "0")}_${safeSlug(u)}${ext}`;
      const dst = path.join(httpDir, fname);
      fs.writeFileSync(dst, resolved.buf);
      const sha = crypto.createHash("sha256").update(resolved.buf).digest("hex");
      items.push({
        kind: isHtml ? "html" : "http_script",
        url: u,
        request_key: r["requestId"],
        sha256: sha,
        size: resolved.buf.length,
        saved_file: path.relative(outDir, dst),
      });
    }
  }

  // 2. Export jscall/script_*.js & eval_*.js
  const jscallDir = path.join(s.trace_root, "jscall");
  if (fs.existsSync(jscallDir)) {
    const scriptSub = path.join(outDir, "jscall_scripts");
    fs.mkdirSync(scriptSub, { recursive: true });
    const jsFiles = [
      ...globSync(path.join(jscallDir, "script_*.js")),
      ...(includeEvals ? globSync(path.join(jscallDir, "eval_*.js")) : []),
    ].sort();
    for (const f of jsFiles) {
      const bn = path.basename(f);
      if (urlContains && !bn.includes(urlContains)) continue;
      const isEval = bn.startsWith("eval_");
      const rawBuf = fs.readFileSync(f);
      let paddingBytes = 0;
      while (paddingBytes < rawBuf.length) {
        const b = rawBuf[paddingBytes];
        if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) paddingBytes++;
        else break;
      }
      const outBuf = (isEval && trimEvalPadding && paddingBytes > 0)
        ? rawBuf.subarray(paddingBytes)
        : rawBuf;
      const dst = path.join(scriptSub, bn);
      fs.writeFileSync(dst, outBuf);
      items.push({
        kind: isEval ? "eval" : "script",
        sha256: bn.replace(/^(script|eval)_/, "").split("_")[0],
        size: outBuf.length,
        original_size: rawBuf.length,
        padding_bytes: paddingBytes,
        saved_file: path.relative(outDir, dst),
      });
    }
  }

  // 3. Export wasm/*.wasm
  const wasmDir = path.join(s.trace_root, "wasm");
  if (fs.existsSync(wasmDir)) {
    const wasmFiles = globSync(path.join(wasmDir, "*.wasm")).sort();
    if (wasmFiles.length > 0) {
      const wasmSub = path.join(outDir, "wasm");
      fs.mkdirSync(wasmSub, { recursive: true });
      for (const wf of wasmFiles) {
        const bn = path.basename(wf);
        const dst = path.join(wasmSub, bn);
        fs.copyFileSync(wf, dst);
        items.push({
          kind: "wasm",
          sha256: bn.replace(/^wasm_/, "").split("_")[0],
          size: fs.statSync(dst).size,
          saved_file: path.relative(outDir, dst),
        });
      }
    }
  }

  const manifest = {
    session_id: s.session_id,
    trace_root: s.trace_root,
    created_at: new Date().toISOString(),
    count: items.length,
    items,
  };
  const manifestPath = path.join(outDir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");

  return makeResult({
    session_id: s.session_id,
    out_dir: outDir,
    manifest_path: manifestPath,
    count: items.length,
    items: items.slice(0, 120),
    truncated: items.length > 120,
  }, { traceRoot: s.trace_root, toolName: "snapshot_scripts" });
});

export const getApiFootprint = TOOLS.get("get_api_footprint")!.handler;
export const listScripts = TOOLS.get("list_scripts")!.handler;
export const getRoots = TOOLS.get("get_roots")!.handler;
export const getRootCauses = TOOLS.get("get_root_causes")!.handler;
export const getExceptions = TOOLS.get("get_exceptions")!.handler;
export const diffSessions = TOOLS.get("diff_sessions")!.handler;
export const getMessages = TOOLS.get("get_messages")!.handler;
export const snapshotScripts = TOOLS.get("snapshot_scripts")!.handler;
