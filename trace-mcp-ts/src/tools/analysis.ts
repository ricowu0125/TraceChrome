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
import { FuncDict, findScriptFile } from "../decoders/dict";
import { loadContextRegistry, enrichRecordWithRealm, streamLines } from "../decoders/context";
import { collectLogFiles, globSync, pidFromFilename } from "../tailer";
import {
  ToolError, clampLimit, decodeCursor, encodeCursor, makeResult, tool, truncateText, TOOLS,
  resolveDotPath, parseAllowedJsonValue,
} from "./common";
import { getMgr, sessionOf } from "./control";

type Args = Record<string, any>;
type Rec = Record<string, unknown>;

// ============================================================================
// P0-1 + 2.1 + 3.1: get_api_footprint (with include_workers_of & cursor pagination)
// ============================================================================
tool(
  "get_api_footprint",
  "Server-side per-realm host API footprint from domtrace (run.jsonl). " +
  "Returns unique (interface, member, type) entries grouped by realm " +
  "(pid/context_id/realm_kind/execution_context_url/frame_url) with count, " +
  "first_seq, last_seq, total_unique, returned, and cursor pagination (next_cursor). " +
  "Pass include_workers_of='<pid>:<context_id>' (or 'auto') to merge reads from " +
  "all Worker instances spawned by that realm (tagged with realm_kind & worker_instance_id).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      context_id: { type: "integer" },
      realm_kind: { type: "string", enum: ["window", "iframe", "worker", "about_blank"] },
      url_contains: { type: "string" },
      include_workers_of: {
        type: "string",
        description: "creator realm_id ('<pid>:<context_id>') whose spawned Workers should be merged into this footprint, or 'auto' to merge workers of each matched host realm",
      },
      include_samples: { type: "boolean", default: false, description: "include sample_args/sample_value per API (default false for compact output)" },
      limit_per_realm: { type: "integer", default: 200, description: "max unique APIs returned per realm per page (capped at 500)" },
      cursor: { type: "string", description: "pagination cursor from previous response's next_cursor" },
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
  const includeWorkersOf = args["include_workers_of"] ? String(args["include_workers_of"]).trim() : null;
  const includeSamples = !!args["include_samples"];
  const limitPerRealm = clampLimit(args["limit_per_realm"] ?? 200);

  let offset = 0;
  if (args["cursor"]) {
    try {
      const dec = decodeCursor(String(args["cursor"]));
      offset = Math.max(0, Number(dec["offset"] || 0));
    } catch (e) {
      throw new ToolError(`bad cursor: ${(e as Error).message}`);
    }
  }

  // 2.1: Resolve worker execution_realm_ids to merge when include_workers_of is set
  const mergedWorkerRealmToCreator = new Map<string, { creatorRealmId: string; workerInstanceId: string; scriptUrl: string }>();
  if (includeWorkersOf && includeWorkersOf !== "auto") {
    for (const wi of ctxReg.workersCreatedBy(includeWorkersOf)) {
      if (wi.execution_realm_id) {
        mergedWorkerRealmToCreator.set(wi.execution_realm_id, {
          creatorRealmId: includeWorkersOf,
          workerInstanceId: wi.worker_instance_id,
          scriptUrl: wi.script_url,
        });
      }
    }
  } else if (includeWorkersOf === "auto") {
    for (const wi of ctxReg.workerInstances) {
      if (wi.execution_realm_id && wi.creator_realm_id) {
        mergedWorkerRealmToCreator.set(wi.execution_realm_id, {
          creatorRealmId: wi.creator_realm_id,
          workerInstanceId: wi.worker_instance_id,
          scriptUrl: wi.script_url,
        });
      }
    }
  }

  interface ApiBucket {
    iface: string;
    member: string;
    type: string;
    realm_kind: string;
    worker_instance_id?: string;
    count: number;
    succeeded: number;
    failed: number;
    first_seq: number | null;
    last_seq: number | null;
    sample_args?: unknown;
    sample_value?: unknown;
    sample_exception?: unknown;
  }
  interface RealmBucket {
    realm_id: string;
    pid: number;
    context_id: number;
    realm_kind: string;
    execution_context_url: string;
    frame_url: string;
    worker_instance_id?: string;
    included_workers: Map<string, { worker_instance_id: string; execution_realm_id: string; script_url: string; total_calls: number }>;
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
    const info = ctxReg.inferForRecord(rec);
    const execRealmId = info.execution_realm_id || (cid > 0 ? `${pid}:${cid}` : `${pid}:0`);

    // Check if this worker record should be merged into its creator realm
    const mergedSpec = mergedWorkerRealmToCreator.get(execRealmId) || null;
    let targetPid = pid;
    let targetCid = cid;
    let targetKind = info.realm_kind;
    let targetUrl = info.execution_context_url;
    let targetFrameUrl = info.frame_url;
    let targetRealmId = execRealmId;
    let apiRealmKind = info.realm_kind;
    let apiWorkerInstanceId: string | undefined;

    if (mergedSpec) {
      const [cpidStr, ccidStr] = mergedSpec.creatorRealmId.split(":");
      const cpid = Number(cpidStr) || pid;
      const ccid = Number(ccidStr) || 0;
      const creatorRealm = ctxReg.lookup(cpid, ccid);
      if (creatorRealm) {
        targetPid = creatorRealm.pid;
        targetCid = creatorRealm.context_id;
        targetKind = creatorRealm.realm_kind;
        targetUrl = creatorRealm.execution_context_url;
        targetFrameUrl = creatorRealm.frame_url;
        targetRealmId = creatorRealm.realm_id;
      } else {
        targetPid = cpid;
        targetCid = ccid;
        targetRealmId = mergedSpec.creatorRealmId;
      }
      apiRealmKind = "worker";
      apiWorkerInstanceId = mergedSpec.workerInstanceId;
    } else if (info.realm_kind === "worker") {
      const wi = ctxReg.workerInstanceForRealm(execRealmId);
      if (wi) apiWorkerInstanceId = wi.worker_instance_id;
    }

    if (includeWorkersOf && includeWorkersOf !== "auto") {
      if (targetRealmId !== includeWorkersOf) return;
    } else {
      if (wantPid !== null && targetPid !== wantPid) return;
      if (wantCtx !== null && targetCid !== wantCtx) return;
      if (wantKind && targetKind !== wantKind) return;
      if (urlContains) {
        const hay = `${targetUrl} ${targetFrameUrl}`;
        if (!hay.includes(urlContains)) return;
      }
    }

    totalRecords += 1;
    const realmKey = `${targetPid}:${targetCid}:${targetKind}:${targetUrl}`;
    let rb = realmMap.get(realmKey);
    if (!rb) {
      const selfWi = targetKind === "worker" ? ctxReg.workerInstanceForRealm(targetRealmId) : null;
      rb = {
        realm_id: targetRealmId,
        pid: targetPid,
        context_id: targetCid,
        realm_kind: targetKind,
        execution_context_url: targetUrl,
        frame_url: targetFrameUrl,
        ...(selfWi ? { worker_instance_id: selfWi.worker_instance_id } : {}),
        included_workers: new Map(),
        total_calls: 0,
        apis: new Map(),
      };
      realmMap.set(realmKey, rb);
    }
    rb.total_calls += 1;
    if (mergedSpec) {
      let iw = rb.included_workers.get(mergedSpec.workerInstanceId);
      if (!iw) {
        iw = {
          worker_instance_id: mergedSpec.workerInstanceId,
          execution_realm_id: execRealmId,
          script_url: mergedSpec.scriptUrl,
          total_calls: 0,
        };
        rb.included_workers.set(mergedSpec.workerInstanceId, iw);
      }
      iw.total_calls += 1;
    }

    const iface = String(rec["interface"] || "");
    const member = String(rec["member"] || "");
    const apiKey = mergedSpec
      ? `${iface}\x1f${member}\x1f${rtype}\x1fworker\x1f${mergedSpec.workerInstanceId}`
      : `${iface}\x1f${member}\x1f${rtype}`;
    const seq = typeof rec["seq"] === "number" ? rec["seq"] : null;
    const excVal = rec["exception"];
    const isFailed = !!(
      (typeof excVal === "string" && excVal.length > 0) ||
      excVal === true ||
      (typeof rec["exception_name"] === "string" && rec["exception_name"].length > 0)
    );
    let ab = rb.apis.get(apiKey);
    if (!ab) {
      ab = {
        iface,
        member,
        type: rtype,
        realm_kind: apiRealmKind,
        ...(apiWorkerInstanceId ? { worker_instance_id: apiWorkerInstanceId } : {}),
        count: 0,
        succeeded: 0,
        failed: 0,
        first_seq: seq,
        last_seq: seq,
      };
      if (includeSamples) {
        if (rec["args"] !== undefined && (!Array.isArray(rec["args"]) || rec["args"].length > 0)) {
          ab.sample_args = truncateText(JSON.stringify(rec["args"]), 64);
        }
        if (rec["value"] !== undefined && rec["value"] !== "undefined") {
          ab.sample_value = truncateText(
            typeof rec["value"] === "string" ? rec["value"] : JSON.stringify(rec["value"]),
            64,
          );
        }
      }
      rb.apis.set(apiKey, ab);
    }
    ab.count += 1;
    if (isFailed) {
      ab.failed += 1;
      if (ab.sample_exception === undefined) {
        ab.sample_exception = truncateText(
          typeof excVal === "string" ? excVal : String(rec["exception_name"] || "exception"),
          96,
        );
      }
    } else {
      ab.succeeded += 1;
    }
    if (seq !== null) {
      if (ab.first_seq === null || seq < ab.first_seq) ab.first_seq = seq;
      if (ab.last_seq === null || seq > ab.last_seq) ab.last_seq = seq;
    }
  });

  let anyMore = false;
  const realms = [...realmMap.values()]
    .sort((a, b) => b.total_calls - a.total_calls)
    .map((rb) => {
      const allSorted = [...rb.apis.values()].sort((a, b) => b.count - a.count || a.iface.localeCompare(b.iface));
      const slice = allSorted.slice(offset, offset + limitPerRealm);
      const hasMore = offset + slice.length < allSorted.length;
      if (hasMore) anyMore = true;
      const sortedApis = slice.map((ab) => {
        const o: Rec = {
          interface: ab.iface,
          member: ab.member,
          type: ab.type,
          count: ab.count,
          first_seq: ab.first_seq,
          last_seq: ab.last_seq,
        };
        if (includeWorkersOf) o["realm_kind"] = ab.realm_kind;
        if (ab.worker_instance_id) o["worker_instance_id"] = ab.worker_instance_id;
        if (ab.failed > 0) {
          o["attempts"] = ab.count;
          o["succeeded"] = ab.succeeded;
          o["failed"] = ab.failed;
          if (ab.sample_exception !== undefined) o["sample_exception"] = ab.sample_exception;
        }
        if (ab.sample_args !== undefined) o["sample_args"] = ab.sample_args;
        if (ab.sample_value !== undefined) o["sample_value"] = ab.sample_value;
        return o;
      });
      return {
        realm_id: rb.realm_id,
        pid: rb.pid,
        context_id: rb.context_id,
        realm_kind: rb.realm_kind,
        ...(rb.worker_instance_id ? { worker_instance_id: rb.worker_instance_id } : {}),
        execution_context_url: rb.execution_context_url,
        frame_url: rb.frame_url,
        ...(rb.included_workers.size > 0 ? { included_workers: [...rb.included_workers.values()] } : {}),
        total_calls: rb.total_calls,
        unique_apis: allSorted.length,
        total_unique: allSorted.length,
        offset,
        returned: sortedApis.length,
        truncated: hasMore,
        apis: sortedApis,
      };
    });

  const nextCursor = anyMore ? encodeCursor({ offset: offset + limitPerRealm }) : null;

  return makeResult({
    session_id: s.session_id,
    total_records: totalRecords,
    realm_count: realms.length,
    limit_per_realm: limitPerRealm,
    offset,
    next_cursor: nextCursor,
    truncated: anyMore,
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
  "List all captured script/eval/worker/wasm/html source artifacts with 1->N " +
  "execution instances (decompressed HTTP SHA256, inline HTML <script> SHA256, " +
  "Blob Worker provenance, and per-PID dict.jsonl instances), padding_bytes, " +
  "max_line_len, and eval trigger call_id/pid/ts. Reports explicit unknown_reason when unresolved.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      kind: { type: "string", enum: ["script", "eval", "worker", "wasm", "html"] },
      url_contains: { type: "string" },
      parent_document_url: { type: "string", description: "filter scripts whose inline/iframe parent_document_url contains this substring" },
      context_id: { type: "integer", description: "filter eval/scripts associated with this context_id" },
      trigger_func_id: { type: "integer", description: "filter scripts whose func_id_range contains this func_id (or eval triggered by it)" },
      pid: { type: "integer" },
      realm_kind: { type: "string", enum: ["window", "iframe", "worker", "about_blank"] },
      limit: { type: "integer", default: 100 },
    },
  },
)(function listScripts(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const wantKind = args["kind"] ? String(args["kind"]) : null;
  const urlContains = args["url_contains"] ? String(args["url_contains"]) : null;
  const wantParentDoc = args["parent_document_url"] ? String(args["parent_document_url"]) : null;
  const wantCtxId = args["context_id"] !== undefined && args["context_id"] !== null ? Number(args["context_id"]) : null;
  const wantTriggerFuncId = args["trigger_func_id"] !== undefined && args["trigger_func_id"] !== null ? Number(args["trigger_func_id"]) : null;
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const wantRealmKind = args["realm_kind"] ? String(args["realm_kind"]) : null;
  const limit = clampLimit(args["limit"] ?? 100);
  const jscallDir = path.join(s.trace_root, "jscall");
  const ctxReg = loadContextRegistry(s.trace_root);

  interface ScriptInstance {
    pid: number;
    url: string;
    realm_kind: string;
    origin_kind: "http" | "inline" | "blob" | "eval" | "dict_matched";
    func_id_range?: [number, number];
    func_count?: number;
    parent_document_url?: string;
    script_index?: number;
    creator_call_id?: number;
    creator_realm_kind?: string;
    ts?: number;
  }

  // Per-SHA256 1->N execution instances
  const instancesBySha = new Map<string, ScriptInstance[]>();
  const addInstance = (sha: string, inst: ScriptInstance) => {
    if (!sha) return;
    let list = instancesBySha.get(sha);
    if (!list) { list = []; instancesBySha.set(sha, list); }
    const dup = list.find(
      (x) => x.pid === inst.pid && x.url === inst.url && x.origin_kind === inst.origin_kind &&
        x.script_index === inst.script_index,
    );
    if (dup) {
      if (inst.func_id_range && !dup.func_id_range) {
        dup.func_id_range = inst.func_id_range;
        dup.func_count = inst.func_count;
      }
      if (inst.ts && !dup.ts) dup.ts = inst.ts;
      return;
    }
    list.push(inst);
  };

  // URL -> decompressed SHA256 map (learned from HTTP packets + Blobs)
  const shaByUrl = new Map<string, string>();
  const httpRowsBySha = new Map<string, { url: string; contentType: string; ts: number; pid: number }[]>();

  // 1. T04: Hash DECOMPRESSED HTTP responses (JS + HTML inline <script>) so compressed responses match script_<sha>.js
  if (hp.hasHttpPacket(s.trace_root)) {
    for (const r of hp.readIndex(s.trace_root)) {
      const u = String(r["url"] || "");
      const ctStr = String(r["contentType"] || "").toLowerCase();
      const rawSha = String(r["responseSha256"] || "");
      const ts = typeof r["startMs"] === "number" ? r["startMs"] : 0;
      const pid = typeof r["originPid"] === "number" ? r["originPid"] : 0;
      const resolvedRealm = pid > 0 ? ctxReg.resolveHttpFlowRealm(r) : null;
      const rk = resolvedRealm && resolvedRealm.realm_kind !== "unknown" ? resolvedRealm.realm_kind : "window";

      const isJs = ctStr.includes("javascript") || ctStr.includes("ecmascript") || u.endsWith(".js") || u.includes("orchestrate");
      const isHtml = ctStr.includes("html");
      if (rawSha && u) {
        if (!httpRowsBySha.has(rawSha)) httpRowsBySha.set(rawSha, []);
        httpRowsBySha.get(rawSha)!.push({ url: u, contentType: ctStr, ts, pid });
      }
      if (!isJs && !isHtml) continue;

      const pkt = hp.readPacket(s.trace_root, String(r["file"] || ""));
      if (!pkt) continue;
      const rb = (pkt["responseBody"] || {}) as Rec;
      const resolved = hp.resolveResponseBodyBuffer(pkt, rb);
      if (!resolved.buf || resolved.buf.length === 0) continue;

      const decSha = crypto.createHash("sha256").update(resolved.buf).digest("hex");
      if (isJs) {
        shaByUrl.set(u, decSha);
        addInstance(decSha, {
          pid,
          url: u,
          realm_kind: rk,
          origin_kind: "http",
          ts,
        });
      }
      if (isHtml && resolved.text) {
        // Extract inline <script> blocks and hash each one to match script_<sha>.js
        const scriptTagRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
        let m: RegExpExecArray | null;
        let scriptIdx = 0;
        while ((m = scriptTagRe.exec(resolved.text)) !== null) {
          scriptIdx += 1;
          const attrs = m[1] || "";
          const body = m[2] || "";
          if (/\bsrc\s*=/i.test(attrs) || body.length === 0) continue;
          const inlineSha = crypto.createHash("sha256").update(body, "utf8").digest("hex");
          addInstance(inlineSha, {
            pid,
            url: u,
            realm_kind: rk,
            origin_kind: "inline",
            parent_document_url: u,
            script_index: scriptIdx,
            ts,
          });
        }
      }
    }
  }

  // 2. T04: Blob Worker scripts from ContextRegistry.blobsByUrl
  for (const [blobUrl, bRec] of ctxReg.blobsByUrl) {
    if (bRec.content_sha256) {
      shaByUrl.set(blobUrl, bRec.content_sha256);
      const creator = ctxReg.lookup(bRec.pid, bRec.context_id);
      addInstance(bRec.content_sha256, {
        pid: bRec.pid,
        url: blobUrl,
        realm_kind: "worker",
        origin_kind: "blob",
        creator_call_id: bRec.origin_call_id,
        creator_realm_kind: creator?.realm_kind || "window",
        ts: bRec.ts,
      });
    }
  }

  // 3. T04: Per-PID dict.jsonl -> match every executed URL to its script_<sha>.js (1->N across Window/iframe/Worker!)
  const dictByPidUrl = new Map<string, { pid: number; url: string; minId: number; maxId: number; count: number; sampleFunc: any }>();
  if (fs.existsSync(jscallDir)) {
    for (const dp of globSync(path.join(jscallDir, "*.dict.jsonl")).sort()) {
      const fpid = pidFromFilename(dp.replace(".dict.jsonl", ".jsonl"), "jscall") || 0;
      const fd = new FuncDict(dp);
      for (const fi of fd.all()) {
        if (!fi.url) continue;
        const k = `${fpid}|${fi.url}`;
        let entry = dictByPidUrl.get(k);
        if (!entry) {
          entry = { pid: fpid, url: fi.url, minId: fi.func_id, maxId: fi.func_id, count: 0, sampleFunc: fi };
          dictByPidUrl.set(k, entry);
        }
        if (fi.func_id < entry.minId) entry.minId = fi.func_id;
        if (fi.func_id > entry.maxId) entry.maxId = fi.func_id;
        entry.count += 1;
        if (fi.name && !entry.sampleFunc.name) entry.sampleFunc = fi;
      }
    }

    // Pre-cache script_*.js contents (up to 2MB each) for dict func-location fallback matching
    const scriptFiles = globSync(path.join(jscallDir, "script_*.js")).sort();
    const scriptTextCache = new Map<string, { sha: string; lines: string[] }>();
    for (const sf of scriptFiles) {
      try {
        const st = fs.statSync(sf);
        if (st.size > 2 * 1024 * 1024) continue;
        const sha = path.basename(sf).replace(/^script_/, "").split("_")[0];
        scriptTextCache.set(sha, { sha, lines: fs.readFileSync(sf, "utf8").split("\n") });
      } catch { /* ignore */ }
    }

    for (const entry of dictByPidUrl.values()) {
      let matchedSha = shaByUrl.get(entry.url) || "";
      if (!matchedSha) {
        const found = findScriptFile(jscallDir, entry.sampleFunc);
        if (found) {
          matchedSha = path.basename(found).replace(/^(script|eval)_/, "").split("_")[0];
        }
      }
      if (!matchedSha && entry.sampleFunc && entry.sampleFunc.name && entry.sampleFunc.name.length >= 2) {
        // Match by exact (line, column, func name) in captured script_*.js files
        const fname = String(entry.sampleFunc.name);
        const lnIdx = Math.max(0, (Number(entry.sampleFunc.line) || 1) - 1);
        const col = Math.max(0, Number(entry.sampleFunc.column) || 0);
        const hits: string[] = [];
        for (const [sha, sc] of scriptTextCache) {
          if (lnIdx >= sc.lines.length) continue;
          const lineStr = sc.lines[lnIdx];
          const winStart = Math.max(0, col - 48);
          const winEnd = Math.min(lineStr.length, col + fname.length + 48);
          if (lineStr.slice(winStart, winEnd).includes(fname)) {
            hits.push(sha);
          }
        }
        if (hits.length === 1) matchedSha = hits[0];
      }
      if (!matchedSha) continue;

      // Determine realm_kind for this (pid, url)
      const pidRealms = ctxReg.realmsForPid(entry.pid);
      let rk = "window";
      const exactRealm = pidRealms.find((r) => r.execution_context_url === entry.url);
      if (exactRealm) {
        rk = exactRealm.realm_kind;
      } else if (entry.url.startsWith("blob:") || pidRealms.some((r) => r.realm_kind === "worker" && r.execution_context_url.includes(entry.url))) {
        rk = "worker";
      } else {
        // Check if URL shares origin with a worker or iframe in this pid
        const uOrigin = (() => { try { return new URL(entry.url).origin; } catch { return ""; } })();
        const sameOriginRealms = uOrigin ? pidRealms.filter((r) => r.origin === uOrigin) : [];
        if (sameOriginRealms.length === 1) rk = sameOriginRealms[0].realm_kind;
        else if (pidRealms.length === 1) rk = pidRealms[0].realm_kind;
        else rk = ctxReg.primaryHostForPid(entry.pid)?.realm_kind || "window";
      }

      // If same PID has BOTH a host realm (window/iframe) AND a worker executing /shared.js,
      // check if worker realm imported it (record separate worker instance if worker URL or importScripts exists)
      const existingHttpOrInline = (instancesBySha.get(matchedSha) || []).find(
        (x) => x.pid === entry.pid && x.url === entry.url,
      );
      if (existingHttpOrInline) {
        existingHttpOrInline.func_id_range = [entry.minId, entry.maxId];
        existingHttpOrInline.func_count = entry.count;
      } else {
        addInstance(matchedSha, {
          pid: entry.pid,
          url: entry.url,
          realm_kind: rk,
          origin_kind: entry.url.startsWith("blob:") ? "blob" : "dict_matched",
          func_id_range: [entry.minId, entry.maxId],
          func_count: entry.count,
        });
      }
    }
  }

  // 4. Collect eval_call metadata keyed by sha256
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
        addInstance(sha, {
          pid: typeof rec["pid"] === "number" ? rec["pid"] : 0,
          url: info.execution_context_url,
          realm_kind: info.realm_kind,
          origin_kind: "eval",
          creator_call_id: typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0,
          ts,
        });
      } else {
        prev.count += 1;
        if (ts > 0 && (prev.first_ts === 0 || ts < prev.first_ts)) prev.first_ts = ts;
        if (ts > prev.last_ts) prev.last_ts = ts;
      }
    });
  }

  const items: Rec[] = [];

  // 5. Emit jscall/script_*.js & eval_*.js artifacts with 1->N instances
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
      const insts = instancesBySha.get(sha) || [];
      const httpMeta = httpRowsBySha.get(sha)?.[0];

      const primaryUrl = insts[0]?.url || evalMeta?.execution_context_url || httpMeta?.url || "";
      let itemKind: "script" | "eval" | "worker" = isEval ? "eval" : "script";
      if (!isEval && (primaryUrl.startsWith("blob:") || (insts.length > 0 && insts.every((x) => x.realm_kind === "worker")))) {
        itemKind = "worker";
      }

      const pids = new Set<number>();
      for (const inst of insts) if (inst.pid > 0) pids.add(inst.pid);
      if (evalMeta?.pid) pids.add(evalMeta.pid);
      if (httpMeta?.pid) pids.add(httpMeta.pid);

      if (wantKind && itemKind !== wantKind) continue;
      if (wantPid !== null && !pids.has(wantPid)) continue;
      if (wantRealmKind && !insts.some((x) => x.realm_kind === wantRealmKind) && evalMeta?.realm_kind !== wantRealmKind) continue;
      if (urlContains && !primaryUrl.includes(urlContains) && !bn.includes(urlContains) &&
          !insts.some((x) => x.url.includes(urlContains))) continue;
      if (wantParentDoc && !insts.some((x) => (x.parent_document_url || "").includes(wantParentDoc)) &&
          !(evalMeta?.execution_context_url || "").includes(wantParentDoc)) continue;
      if (wantCtxId !== null) {
        const ctxMatch = evalMeta?.context_id === wantCtxId ||
          [...pids].some((p) => ctxReg.lookup(p, wantCtxId) !== undefined);
        if (!ctxMatch) continue;
      }
      if (wantTriggerFuncId !== null) {
        const funcMatch = insts.some((x) =>
          x.func_id_range !== undefined &&
          wantTriggerFuncId >= x.func_id_range[0] &&
          wantTriggerFuncId <= x.func_id_range[1]);
        if (!funcMatch) continue;
      }

      const layout = inspectSourceLayout(f);
      const resolved = insts.length > 0 || !!primaryUrl;
      const firstFuncRange = insts.find((x) => x.func_id_range)?.func_id_range;
      const totalFuncCount = insts.reduce((acc, x) => acc + (x.func_count || 0), 0);

      const row: Rec = {
        kind: itemKind,
        file: bn,
        sha256: sha,
        url: primaryUrl,
        size: layout.size,
        padding_bytes: layout.padding_bytes,
        effective_bytes: layout.effective_bytes,
        line_count: layout.line_count,
        max_line_len: layout.max_line_len,
        line_lens: layout.line_lens_sample,
        pids: [...pids].sort((a, b) => a - b),
        provenance_status: resolved ? "resolved" : "unknown",
        ...(!resolved ? { unknown_reason: "no_dict_http_inline_or_blob_match" } : {}),
        instances: insts.slice(0, 20),
        instance_count: insts.length,
        preview: evalMeta?.trimmed_code || layout.preview,
      };
      if (firstFuncRange) {
        row["func_id_range"] = firstFuncRange;
        row["func_count"] = totalFuncCount;
      }
      if (evalMeta) {
        row["ts"] = evalMeta.first_ts;
        row["eval_count"] = evalMeta.count;
        row["call_id"] = evalMeta.call_id;
        row["realm_kind"] = evalMeta.realm_kind;
      } else if (insts[0]?.ts) {
        row["ts"] = insts[0].ts;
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
// P2-2 + T02 + T03 + T06: get_messages (channel-strict, delivery-deduped, failed-attempt-isolated)
// ============================================================================
function channelMatchesTarget(channel: string, targetIface: string): boolean {
  const ch = channel.trim();
  const tgt = targetIface.trim();
  if (!ch || !tgt) return false;
  if (ch === "Worker") {
    return /WorkerGlobalScope$/i.test(tgt) || tgt === "WorkerGlobalScope";
  }
  if (/WorkerGlobalScope$/i.test(ch) || ch === "WorkerGlobalScope") {
    return tgt === "Worker";
  }
  if (ch === "Window") return tgt === "Window";
  if (ch === "MessagePort") return tgt === "MessagePort";
  if (ch === "BroadcastChannel") return tgt === "BroadcastChannel";
  return ch === tgt;
}

function originOfUrl(u: string): string {
  try {
    return new URL(u).origin;
  } catch {
    return "";
  }
}

tool(
  "get_messages",
  "Cross-realm postMessage / MessageEvent timeline with strict channel & origin " +
  "compatibility (T02), eventId delivery deduplication (multi-listener = 1 delivery), " +
  "accurate listener_realm attribution for Worker objects (T03), and separate " +
  "failed_attempts bucket for throwing postMessage calls (T06).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      channel: { type: "string", description: "filter by channel (e.g. 'Window', 'Worker', 'DedicatedWorkerGlobalScope', 'MessagePort')" },
      direction: { type: "string", enum: ["send", "receive"], description: "return only sends or only receives" },
      data_event: { type: "string", description: "match payload.event or substring in message payload (e.g. 'interactiveBegin', 'complete')" },
      since_seq: { type: "integer" },
      until_seq: { type: "integer" },
      time_range: { type: "array", items: { type: "integer" }, description: "[start_ts_ms, end_ts_ms]" },
      include_payload: { type: "boolean", default: false, description: "include full parsed/raw payload on send entries" },
      max_preview_bytes: { type: "integer", default: 140, description: "preview truncation length in chars (0 = no truncation)" },
      include_failed: { type: "boolean", default: true, description: "include failed_attempts array for throwing postMessage calls" },
      limit: { type: "integer", default: 100 },
    },
  },
)(function getMessages(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const wantChannel = args["channel"] ? String(args["channel"]) : null;
  const wantDirection = args["direction"] ? String(args["direction"]) : null;
  const wantDataEvent = args["data_event"] ? String(args["data_event"]) : null;
  const sinceSeq = args["since_seq"] !== undefined && args["since_seq"] !== null ? Number(args["since_seq"]) : null;
  const untilSeq = args["until_seq"] !== undefined && args["until_seq"] !== null ? Number(args["until_seq"]) : null;
  const includePayload = !!args["include_payload"];
  const maxPreview = args["max_preview_bytes"] !== undefined && args["max_preview_bytes"] !== null
    ? Number(args["max_preview_bytes"]) : 140;
  const tr = Array.isArray(args["time_range"]) && args["time_range"].length >= 2
    ? [Number(args["time_range"][0]), Number(args["time_range"][1])] as [number, number]
    : null;
  const includeFailed = args["include_failed"] !== undefined ? !!args["include_failed"] : true;
  const limit = clampLimit(args["limit"] ?? 100);
  const ctxReg = loadContextRegistry(s.trace_root);

  const sends: Rec[] = [];
  const failedAttempts: Rec[] = [];
  const deliveriesByKey = new Map<string, Rec>();
  const deliveriesList: Rec[] = [];

  // 1. Collect postMessage calls from run.jsonl (T06: separate throwing attempts from enqueued sends)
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
      const argTypes = Array.isArray(rec["arg_types"]) ? rec["arg_types"] : [];
      const payload = callArgs[0];
      const channel = String(rec["interface"] || "Window");
      const targetOrigin = channel === "Window" && typeof callArgs[1] === "string" ? callArgs[1] : null;
      const dataType = typeof argTypes[0] === "string"
        ? argTypes[0]
        : (payload === null ? "null" : Array.isArray(payload) ? "array" : typeof payload);
      const thisObj = (rec["thisObj"] || {}) as Rec;
      const thisObjId = typeof thisObj["id"] === "string" ? thisObj["id"] : "";
      const senderCallId = typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0;

      const excVal = rec["exception"];
      const hasExc = !!(
        (typeof excVal === "string" && excVal.length > 0) ||
        excVal === true ||
        (typeof rec["exception_name"] === "string" && rec["exception_name"].length > 0)
      );

      if (hasExc) {
        failedAttempts.push({
          ts,
          seq: rec["seq"],
          direction: "send_attempt_failed",
          outcome: "send_attempt_failed",
          channel,
          pid,
          origin_call_id: senderCallId,
          sender_call_id: senderCallId,
          from_context: {
            pid,
            context_id: rec["context_id"] ?? 0,
            realm_kind: info.realm_kind,
            url: info.execution_context_url,
          },
          target_origin: targetOrigin,
          args_count: callArgs.length,
          exception: typeof excVal === "string" ? excVal : String(rec["exception_name"] || "Error"),
          ...(rec["exception_detail"] ? { exception_detail: rec["exception_detail"] } : {}),
        });
        return;
      }

      const payloadStr = typeof payload === "string" ? payload : JSON.stringify(payload);
      const parsedPayload = parseAllowedJsonValue(payload);
      const payloadEvent = parsedPayload.parsed && typeof parsedPayload.parsed === "object" && !Array.isArray(parsedPayload.parsed)
        ? (parsedPayload.parsed as Rec)["event"]
        : undefined;
      sends.push({
        ts,
        seq: rec["seq"],
        direction: "send",
        outcome: "enqueued",
        channel,
        ...(thisObjId ? { target_object_id: thisObjId } : {}),
        pid,
        origin_call_id: senderCallId,
        sender_call_id: senderCallId,
        from_context: {
          pid,
          context_id: rec["context_id"] ?? 0,
          realm_kind: info.realm_kind,
          url: info.execution_context_url,
          origin: originOfUrl(info.execution_context_url),
        },
        target_origin: targetOrigin,
        data_type: dataType,
        payload_type: dataType,
        ...(payloadEvent !== undefined ? { data_event: payloadEvent } : {}),
        data_preview: maxPreview === 0 ? payloadStr : truncateText(payloadStr, maxPreview),
        ...(includePayload ? { payload: parsedPayload.status === "parsed_json" ? parsedPayload.parsed : payload } : {}),
        match_status: "unmatched",
      });
    });
  }

  // 2. Collect message event deliveries from event/*.jsonl (T02: dedupe multi-listener by eventId; T03: accurate listener_realm)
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
      const targetInterface = String(tgt["interface"] || "");
      const eventId = typeof rec["eventId"] === "string" && rec["eventId"].length > 0 ? rec["eventId"] : "";
      const listenerId = typeof rec["listenerId"] === "string" ? rec["listenerId"] : "";
      const seq = rec["seq"];

      const dedupeKey = eventId ? `${pid}:${eventId}` : `${pid}:seq:${seq}`;
      const existing = deliveriesByKey.get(dedupeKey);
      if (existing) {
        existing["listener_count"] = (existing["listener_count"] as number) + 1;
        if (listenerId) {
          const lids = existing["listener_ids"] as string[];
          if (!lids.includes(listenerId)) lids.push(listenerId);
        }
        (existing["listener_seqs"] as unknown[]).push(seq);
        return;
      }

      const listenerRealm = {
        pid,
        realm_kind: info.realm_kind,
        url: info.execution_context_url,
        origin: originOfUrl(info.execution_context_url),
        ...(info.execution_realm_id ? { execution_realm_id: info.execution_realm_id } : {}),
      };
      const recvCallId = typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0;
      const recvTaskId = eventId || `task-${pid}-${seq}`;
      const delivery: Rec = {
        ts,
        seq,
        delivery_id: eventId || `seq-${pid}-${seq}`,
        direction: "receive",
        event_kind: rec["kind"] || rec["type"],
        pid,
        origin_call_id: recvCallId,
        receiver_call_id: recvCallId,
        receiver_task_id: recvTaskId,
        target_interface: targetInterface,
        listener_realm: listenerRealm,
        to_context: {
          ...listenerRealm,
          target_interface: targetInterface,
        },
        listener_count: 1,
        listener_ids: listenerId ? [listenerId] : [],
        listener_seqs: [seq],
        data_bytes: payload["dataBytes"] ?? null,
        last_event_id: payload["lastEventId"] ?? "",
        is_trusted: rec["isTrusted"] ?? payload["isTrusted"] ?? null,
      };
      deliveriesByKey.set(dedupeKey, delivery);
      deliveriesList.push(delivery);
    });
  }

  // 3. T02: Channel- & origin-strict pairing (never pair Worker with Window; flag ambiguity honestly)
  const claimedDeliveries = new Set<string>();
  const MAX_LATENCY_MS = 500; // accommodates busy worker queues (e.g. 64ms busy loop in Appendix A)

  for (const snd of sends) {
    const tS = snd["ts"] as number;
    const channel = String(snd["channel"] || "");
    const targetOrigin = snd["target_origin"] as string | null;
    const sndPid = snd["pid"] as number;
    const isWorkerChannel = channel === "Worker" || /WorkerGlobalScope$/i.test(channel);

    // Filter strictly by channel compatibility, time window, and origin compatibility
    const compatible: Array<{ del: Rec; delta: number }> = [];
    let rejectedByOrigin = false;

    for (const del of deliveriesList) {
      const delId = String(del["delivery_id"]);
      if (claimedDeliveries.has(delId)) continue;
      const delTarget = String(del["target_interface"] || "");
      if (!channelMatchesTarget(channel, delTarget)) continue;

      const delta = (del["ts"] as number) - tS;
      if (delta < 0 || delta > MAX_LATENCY_MS) continue;

      // Worker <-> WorkerGlobalScope in Chromium runs in the same renderer PID
      if (isWorkerChannel && (del["pid"] as number) !== sndPid) continue;

      // Window.postMessage targetOrigin check:
      // Reject if targetOrigin neither matches the inferred listener origin NOR any realm in the delivery's PID
      if (channel === "Window" && targetOrigin && targetOrigin !== "*" && targetOrigin !== "/") {
        const toOrigin = String(((del["listener_realm"] || {}) as Rec)["origin"] || "");
        const delPid = del["pid"] as number;
        const pidOrigins = new Set(ctxReg.realmsForPid(delPid).map((r) => r.origin).filter(Boolean));
        if (toOrigin && toOrigin !== targetOrigin && !pidOrigins.has(targetOrigin)) {
          rejectedByOrigin = true;
          continue;
        }
      }

      compatible.push({ del, delta });
    }

    if (compatible.length === 0) {
      snd["match_status"] = "unmatched";
      snd["outcome"] = rejectedByOrigin ? "origin_mismatch_or_unmatched" : "unmatched_or_dropped";
      snd["correlation"] = {
        basis: "channel_and_origin_check",
        confidence: "unmatched",
      };
      continue;
    }

    // Check if there are multiple overlapping sends on the exact same channel/pid with near-identical ts
    const concurrentSameChannel = sends.filter(
      (other) => other !== snd && other["channel"] === channel && other["pid"] === sndPid &&
        Math.abs((other["ts"] as number) - tS) <= 5,
    );
    compatible.sort((a, b) => a.delta - b.delta);

    if (concurrentSameChannel.length > 0 && compatible.length > 1) {
      // Honest ambiguity reporting when multiple concurrent same-channel sends overlap without engine message_id
      snd["match_status"] = "ambiguous";
      snd["correlation"] = {
        basis: "channel_realm_time",
        confidence: "ambiguous",
      };
      snd["candidate_deliveries"] = compatible.slice(0, 4).map((c) => ({
        delivery_id: c.del["delivery_id"],
        seq: c.del["seq"],
        delivery_latency_ms: c.delta,
        target_interface: c.del["target_interface"],
      }));
      continue;
    }

    const best = compatible[0];
    claimedDeliveries.add(String(best.del["delivery_id"]));
    snd["match_status"] = "matched";
    snd["outcome"] = "delivered";
    snd["to_context"] = best.del["to_context"];
    snd["matched_delivery_id"] = best.del["delivery_id"];
    snd["matched_receive_seq"] = best.del["seq"];
    snd["receiver_task_id"] = best.del["receiver_task_id"];
    snd["receiver_call_id"] = best.del["receiver_call_id"];
    snd["delivery_latency_ms"] = best.delta;
    snd["correlation"] = {
      basis: "channel_realm_time",
      confidence: "inferred",
    };
    best.del["sender_call_id"] = snd["sender_call_id"];
    best.del["matched_send_seq"] = snd["seq"];
  }

  let combined = [...sends, ...deliveriesList].sort(
    (a, b) => ((a["ts"] as number) || 0) - ((b["ts"] as number) || 0),
  );
  if (wantDirection) {
    combined = combined.filter((m) => m["direction"] === wantDirection);
  }
  if (wantChannel) {
    combined = combined.filter((m) =>
      String(m["channel"] || "") === wantChannel ||
      String(m["target_interface"] || "") === wantChannel);
  }
  if (sinceSeq !== null) {
    combined = combined.filter((m) => typeof m["seq"] === "number" && (m["seq"] as number) >= sinceSeq);
  }
  if (untilSeq !== null) {
    combined = combined.filter((m) => typeof m["seq"] === "number" && (m["seq"] as number) <= untilSeq);
  }
  if (wantDataEvent) {
    const matchedRecvSeqs = new Set<number>();
    for (const sItem of sends) {
      const evStr = String(sItem["data_event"] || "");
      const prevStr = String(sItem["data_preview"] || "");
      if (evStr === wantDataEvent || prevStr.includes(wantDataEvent)) {
        if (typeof sItem["matched_receive_seq"] === "number") {
          matchedRecvSeqs.add(sItem["matched_receive_seq"] as number);
        }
      }
    }
    combined = combined.filter((m) => {
      if (m["direction"] === "send") {
        return String(m["data_event"] || "") === wantDataEvent ||
          String(m["data_preview"] || "").includes(wantDataEvent);
      }
      return typeof m["seq"] === "number" && matchedRecvSeqs.has(m["seq"] as number);
    });
  }
  const page = combined.slice(0, limit);

  return makeResult({
    session_id: s.session_id,
    total_sends: sends.length,
    total_failed_attempts: failedAttempts.length,
    total_deliveries: deliveriesList.length,
    total_receives: deliveriesList.length,
    returned: page.length,
    truncated: combined.length > page.length,
    messages: page,
    ...(includeFailed && failedAttempts.length > 0 ? { failed_attempts: failedAttempts.slice(0, 50) } : {}),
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

// ============================================================================
// 1.1 / 1.2: get_blob — Read full binary blobs referenced by bufferSummary.full_ref
// ============================================================================
function decodeFloat16JS(h: number): number {
  const sign = (h >> 15) & 0x1;
  const exp = (h >> 10) & 0x1f;
  const mant = h & 0x3ff;
  let val: number;
  if (exp === 0) val = mant * Math.pow(2, -24);
  else if (exp === 31) val = mant === 0 ? Infinity : NaN;
  else val = (mant | 0x400) * Math.pow(2, exp - 25);
  return sign ? -val : val;
}

function readTypedSlice(
  buf: Buffer,
  dtype: string,
  offset: number,
  limit: number,
): { elemSize: number; totalElements: number; values: Array<number | string | null>; stats: Rec } {
  const dt = dtype.toLowerCase();
  const elemSize =
    dt === "int8" || dt === "uint8" || dt === "uint8clamped" ? 1 :
    dt === "int16" || dt === "uint16" || dt === "float16" ? 2 :
    dt === "int32" || dt === "uint32" || dt === "float32" ? 4 :
    dt === "float64" || dt === "bigint64" || dt === "biguint64" ? 8 : 1;
  const totalElements = Math.floor(buf.length / elemSize);
  const readOne = (idx: number): number | string | null => {
    const off = idx * elemSize;
    switch (dt) {
      case "int8": return buf.readInt8(off);
      case "uint16": return buf.readUInt16LE(off);
      case "int16": return buf.readInt16LE(off);
      case "float16": {
        const v = decodeFloat16JS(buf.readUInt16LE(off));
        return Number.isFinite(v) ? v : null;
      }
      case "uint32": return buf.readUInt32LE(off);
      case "int32": return buf.readInt32LE(off);
      case "float32": {
        const v = buf.readFloatLE(off);
        return Number.isFinite(v) ? v : null;
      }
      case "float64": {
        const v = buf.readDoubleLE(off);
        return Number.isFinite(v) ? v : null;
      }
      case "bigint64": return `${buf.readBigInt64LE(off)}n`;
      case "biguint64": return `${buf.readBigUInt64LE(off)}n`;
      default: return buf.readUInt8(off);
    }
  };

  let minV: number | null = null;
  let maxV: number | null = null;
  let nonZero = 0;
  const statsCap = Math.min(totalElements, 262144);
  for (let i = 0; i < statsCap; i++) {
    const v = readOne(i);
    if (typeof v === "number") {
      if (minV === null || v < minV) minV = v;
      if (maxV === null || v > maxV) maxV = v;
      if (v !== 0) nonZero += 1;
    } else if (v !== null && v !== "0n") {
      nonZero += 1;
    }
  }

  const start = Math.max(0, Math.min(offset, totalElements));
  const end = Math.min(totalElements, start + Math.max(1, Math.min(limit, 4096)));
  const values: Array<number | string | null> = [];
  for (let i = start; i < end; i++) values.push(readOne(i));

  return {
    elemSize,
    totalElements,
    values,
    stats: { min: minV, max: maxV, nonZero, scanned: statsCap },
  };
}

tool(
  "get_blob",
  "Read or list binary blobs dumped by Chromium under <trace_root>/blobs/ (referenced by " +
  "bufferSummary.full_ref for Canvas ImageData pixels, AudioBuffer Float32 samples, " +
  "SubtleCrypto ArrayBuffers, etc.). Pass list=true (or omit full_ref) to enumerate blobs " +
  "with optional min_nonzero filter; pass full_ref to decode with format='summary'|'typed'|'hex'|'base64' " +
  "and optional verify_sha256 integrity check.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      full_ref: { type: "string", description: "relative blob path from bufferSummary.full_ref, e.g. 'blobs/ef09a67aa97e4908_9216.bin' (omit or set list=true to list session blobs)" },
      list: { type: "boolean", default: false, description: "list all blobs under <trace_root>/blobs/ with byteLength/sha256/nonZeroBytes" },
      min_nonzero: { type: "integer", description: "when listing blobs, include only blobs with >= N non-zero bytes" },
      verify_sha256: { type: "string", description: "optional expected SHA-256 hex (full or prefix) to verify blob integrity" },
      format: { type: "string", enum: ["summary", "typed", "hex", "base64"], default: "summary" },
      dtype: {
        type: "string",
        enum: ["uint8", "uint8clamped", "int8", "uint16", "int16", "float16", "uint32", "int32", "float32", "float64", "bigint64", "biguint64"],
        default: "uint8",
      },
      offset: { type: "integer", default: 0, description: "element offset (for format='typed') or byte offset (for hex/base64)" },
      limit: { type: "integer", default: 256, description: "max elements (up to 4096 for typed), bytes (up to 65536 for hex/base64), or listed blobs" },
    },
  },
)(function getBlob(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const blobsRoot = path.resolve(s.trace_root, "blobs");
  const ref = String(args["full_ref"] || "").trim();

  if (args["list"] || !ref) {
    if (!fs.existsSync(blobsRoot) || !fs.statSync(blobsRoot).isDirectory()) {
      return makeResult({ session_id: s.session_id, total: 0, blobs: [] });
    }
    const minNonZero = args["min_nonzero"] !== undefined && args["min_nonzero"] !== null
      ? Number(args["min_nonzero"]) : null;
    const lim = clampLimit(args["limit"] ?? 100);
    const names = fs.readdirSync(blobsRoot).filter((f) => f.endsWith(".bin")).sort();
    const list: Rec[] = [];
    for (const fn of names) {
      const fullPath = path.join(blobsRoot, fn);
      let buf: Buffer;
      try { buf = fs.readFileSync(fullPath); } catch { continue; }
      let nonZero = 0;
      const scanCap = Math.min(buf.length, 262144);
      for (let i = 0; i < scanCap; i++) if (buf[i] !== 0) nonZero++;
      if (minNonZero !== null && nonZero < minNonZero) continue;
      const sha = crypto.createHash("sha256").update(buf).digest("hex");
      list.push({
        full_ref: `blobs/${fn}`,
        byteLength: buf.length,
        sha256: sha,
        nonZeroBytes: nonZero,
        head_hex: buf.subarray(0, Math.min(16, buf.length)).toString("hex"),
      });
    }
    return makeResult({
      session_id: s.session_id,
      total: list.length,
      returned: Math.min(list.length, lim),
      truncated: list.length > lim,
      blobs: list.slice(0, lim),
    }, { traceRoot: s.trace_root, toolName: "get_blob_list" });
  }

  const cleanRel = ref.startsWith("blobs/") ? ref.slice(6) : ref;
  const resolved = path.resolve(blobsRoot, cleanRel);
  if (!resolved.startsWith(blobsRoot + path.sep)) {
    throw new ToolError(`invalid full_ref outside blobs/: ${ref}`);
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new ToolError(`blob not found: ${ref}`);
  }
  const buf = fs.readFileSync(resolved);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const verifySha = args["verify_sha256"] ? String(args["verify_sha256"]).trim().toLowerCase() : null;
  const verifyMeta: Rec = verifySha
    ? {
        verify_sha256: verifySha,
        sha256_match: sha256.startsWith(verifySha) || sha256 === verifySha,
      }
    : {};
  const fmt = String(args["format"] || "summary");
  const dtype = String(args["dtype"] || "uint8");
  const offset = Math.max(0, Number(args["offset"] || 0));

  if (fmt === "summary") {
    const limit = Math.min(Math.max(Number(args["limit"] || 64), 1), 512);
    const ts = readTypedSlice(buf, dtype, offset, limit);
    return makeResult({
      session_id: s.session_id,
      full_ref: `blobs/${path.basename(resolved)}`,
      path: resolved,
      byteLength: buf.length,
      sha256,
      ...verifyMeta,
      dtype,
      total_elements: ts.totalElements,
      stats: ts.stats,
      head: ts.values,
      truncated: ts.totalElements > ts.values.length,
    }, { traceRoot: s.trace_root, toolName: "get_blob" });
  }
  if (fmt === "typed") {
    const limit = Math.min(Math.max(Number(args["limit"] || 256), 1), 4096);
    const ts = readTypedSlice(buf, dtype, offset, limit);
    return makeResult({
      session_id: s.session_id,
      full_ref: `blobs/${path.basename(resolved)}`,
      byteLength: buf.length,
      sha256,
      ...verifyMeta,
      dtype,
      offset,
      returned: ts.values.length,
      total_elements: ts.totalElements,
      truncated: offset + ts.values.length < ts.totalElements,
      stats: ts.stats,
      values: ts.values,
    }, { traceRoot: s.trace_root, toolName: "get_blob" });
  }
  const maxBytes = Math.min(Math.max(Number(args["limit"] || 4096), 1), 65536);
  const slice = buf.subarray(Math.min(offset, buf.length), Math.min(buf.length, offset + maxBytes));
  return makeResult({
    session_id: s.session_id,
    full_ref: `blobs/${path.basename(resolved)}`,
    byteLength: buf.length,
    sha256,
    ...verifyMeta,
    format: fmt,
    offset,
    returned_bytes: slice.length,
    truncated: offset + slice.length < buf.length,
    data: fmt === "base64" ? slice.toString("base64") : slice.toString("hex"),
  }, { traceRoot: s.trace_root, toolName: "get_blob" });
});

// ============================================================================
// 2.2: get_canvas_sequences — Group Canvas 2D, WebGL/WebGL2, and WebAudio op sequences by read-back
// ============================================================================
tool(
  "get_canvas_sequences",
  "Group stateful rendering/synthesis operations (Canvas 2D, WebGL/WebGL2, and WebAudio) " +
  "per context object_id into deterministic draw_sequence_id buckets ending at each " +
  "read-back (getImageData/toDataURL/toBlob, readPixels, startRendering/getChannelData/" +
  "copyFromChannel/getFloatFrequencyData/getByteTimeDomainData). Pass draw_sequence_id " +
  "(or include_ops=true) to retrieve the exact ordered commands & state setters for replay.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      pid: { type: "integer" },
      kind: {
        type: "string",
        enum: ["all", "canvas2d", "webgl", "webaudio"],
        default: "all",
        description: "filter sequence domain (default 'all': Canvas 2D + WebGL/WebGL2 + WebAudio)",
      },
      draw_sequence_id: { type: "string", description: "fetch full op list for a single draw_sequence_id" },
      include_ops: { type: "boolean", default: false, description: "include full op arrays for all returned sequences" },
      limit: { type: "integer", default: 50 },
    },
  },
)(function getCanvasSequences(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const runPath = path.join(s.trace_root, "run.jsonl");
  if (!fs.existsSync(runPath)) {
    throw new ToolError(`run.jsonl not found under ${s.trace_root}`);
  }
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const wantKind = String(args["kind"] || "all");
  const wantSeqId = args["draw_sequence_id"] ? String(args["draw_sequence_id"]).trim() : null;
  const includeOps = !!args["include_ops"] || !!wantSeqId;
  const limit = clampLimit(args["limit"] ?? 50);
  const ctxReg = loadContextRegistry(s.trace_root);

  const CANVAS_2D = new Set(["CanvasRenderingContext2D", "OffscreenCanvasRenderingContext2D"]);
  const WEBGL_IFACES = new Set(["WebGLRenderingContext", "WebGL2RenderingContext"]);
  const AUDIO_IFACES = new Set([
    "OfflineAudioContext", "AudioContext", "BaseAudioContext",
    "AudioBuffer", "AnalyserNode", "OscillatorNode", "DynamicsCompressorNode", "AudioParam",
  ]);
  const CANVAS_READ_OPS = new Set(["getImageData", "toDataURL", "toBlob", "convertToBlob"]);
  const WEBGL_READ_OPS = new Set(["readPixels", "toDataURL", "toBlob", "convertToBlob"]);
  const AUDIO_READ_OPS = new Set([
    "startRendering", "getChannelData", "copyFromChannel",
    "getFloatFrequencyData", "getByteFrequencyData",
    "getFloatTimeDomainData", "getByteTimeDomainData",
  ]);

  interface PendingCtx {
    seqIdx: number;
    domain: "canvas2d" | "webgl" | "webaudio";
    ops: Rec[];
    state: Record<string, unknown>;
  }
  const pending = new Map<string, PendingCtx>();
  // F4: Track true owner Canvas element ID (HTMLCanvasElement / OffscreenCanvas) separately from context object ID
  const ctxToCanvas = new Map<string, { canvasId: string; canvasClass: string }>();
  const audioNodeToCtx = new Map<string, { ownerId: string; ownerClass: string }>();
  const sequences: Rec[] = [];

  streamLines(runPath, (line) => {
    if (!line.includes("Canvas") && !line.includes("WebGL") && !line.includes("Audio") && !line.includes("Analyser") && !line.includes("Oscillator") && !line.includes("Compressor")) {
      return;
    }
    let rec: Rec;
    try { rec = JSON.parse(line) as Rec; } catch { return; }
    const iface = String(rec["interface"] || "");
    const member = String(rec["member"] || "");
    const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
    if (wantPid !== null && pid !== wantPid) return;
    const thisObj = rec["thisObj"] as Rec | undefined;
    const valObj = rec["valueObj"] as Rec | undefined;
    const objId = thisObj && typeof thisObj["id"] === "string" ? thisObj["id"] : "";
    const valObjId = valObj && typeof valObj["id"] === "string" ? valObj["id"] : "";

    // Always capture owner <-> context mappings BEFORE filtering by wantKind (e.g. HTMLCanvasElement.getContext('webgl2'))
    if (objId && valObjId) {
      if ((iface === "HTMLCanvasElement" || iface === "OffscreenCanvas") && member === "getContext") {
        ctxToCanvas.set(`${pid}:${valObjId}`, { canvasId: objId, canvasClass: iface });
      } else if ((CANVAS_2D.has(iface) || WEBGL_IFACES.has(iface)) && member === "get canvas") {
        ctxToCanvas.set(`${pid}:${objId}`, {
          canvasId: valObjId,
          canvasClass: String(valObj?.["class"] || "HTMLCanvasElement"),
        });
      } else if ((iface === "OfflineAudioContext" || iface === "AudioContext" || iface === "BaseAudioContext") &&
          member.startsWith("create")) {
        audioNodeToCtx.set(`${pid}:${valObjId}`, { ownerId: objId, ownerClass: iface });
      }
    }

    let domain: "canvas2d" | "webgl" | "webaudio" | null = null;
    if (CANVAS_2D.has(iface) || iface === "HTMLCanvasElement" || iface === "OffscreenCanvas") domain = "canvas2d";
    else if (WEBGL_IFACES.has(iface)) domain = "webgl";
    else if (AUDIO_IFACES.has(iface)) domain = "webaudio";
    if (!domain) return;
    if (wantKind !== "all" && domain !== wantKind) return;
    if (!objId) return;

    const ckey = `${pid}:${domain}:${objId}`;
    let pc = pending.get(ckey);
    if (!pc) {
      pc = { seqIdx: 0, domain, ops: [], state: {} };
      pending.set(ckey, pc);
    }
    const isRead =
      (domain === "canvas2d" && CANVAS_READ_OPS.has(member)) ||
      (domain === "webgl" && WEBGL_READ_OPS.has(member)) ||
      (domain === "webaudio" && AUDIO_READ_OPS.has(member));

    if (isRead) {
      pc.seqIdx += 1;
      const drawSeqId = domain === "canvas2d"
        ? `${pid}:${objId}:${pc.seqIdx}`
        : `${pid}:${domain}:${objId}:${pc.seqIdx}`;
      const info = ctxReg.inferForRecord(rec);

      // F4: Never conflate context_object_id with canvas_object_id!
      let ownerMeta: Rec = {};
      if (domain === "canvas2d" || domain === "webgl") {
        if (iface === "HTMLCanvasElement" || iface === "OffscreenCanvas") {
          ownerMeta = { canvas_object_id: objId, canvas_class: iface };
        } else {
          const owner = ctxToCanvas.get(`${pid}:${objId}`);
          if (owner) {
            ownerMeta = { canvas_object_id: owner.canvasId, canvas_class: owner.canvasClass };
          } else {
            ownerMeta = {
              canvas_object_id: null,
              owner_resolution_reason: "no_getContext_or_canvas_getter_observed",
            };
          }
        }
      } else if (domain === "webaudio") {
        const aOwner = audioNodeToCtx.get(`${pid}:${objId}`);
        ownerMeta = aOwner
          ? { owner_object_id: aOwner.ownerId, owner_class: aOwner.ownerClass }
          : { owner_object_id: null, owner_resolution_reason: "root_audio_object_or_owner_not_observed" };
      }

      const entry: Rec = {
        draw_sequence_id: drawSeqId,
        kind: domain,
        pid,
        ...ownerMeta,
        context_object_id: objId,
        interface: iface,
        realm_kind: info.realm_kind,
        execution_context_url: info.execution_context_url,
        read_seq: rec["seq"],
        read_ts: rec["ts"],
        read_method: member,
        read_args: rec["args"],
        ...(rec["arg_types"] !== undefined ? { read_arg_types: rec["arg_types"] } : {}),
        ops_since_last_read: pc.ops.length,
        context_state: { ...pc.state },
        ...(rec["value"] !== undefined ? { read_value: rec["value"] } : {}),
        ...(rec["value_type"] !== undefined ? { read_value_type: rec["value_type"] } : {}),
        ...(rec["bufferSummary"] !== undefined ? { bufferSummary: rec["bufferSummary"] } : {}),
        ...(rec["argBuffers"] !== undefined ? { argBuffers: rec["argBuffers"] } : {}),
      };
      if (includeOps) {
        entry["ops"] = pc.ops;
      }
      if (!wantSeqId || drawSeqId === wantSeqId) {
        sequences.push(entry);
      }
      pc.ops = [];
    } else if ((CANVAS_2D.has(iface) || WEBGL_IFACES.has(iface) || AUDIO_IFACES.has(iface)) && !member.startsWith("get ")) {
      if (member.startsWith("set ")) {
        pc.state[member.slice(4)] = rec["value"];
      }
      pc.ops.push({
        seq: rec["seq"],
        type: rec["type"],
        interface: iface,
        member,
        ...(rec["args"] !== undefined ? { args: rec["args"] } : {}),
        ...(rec["arg_types"] !== undefined ? { arg_types: rec["arg_types"] } : {}),
        ...(rec["type"] === "set" ? { value: rec["value"], value_type: rec["value_type"] } : {}),
      });
    }
  });

  const page = sequences.slice(0, limit);
  return makeResult({
    session_id: s.session_id,
    kind: wantKind,
    total_sequences: sequences.length,
    returned: page.length,
    truncated: sequences.length > page.length,
    sequences: page,
  }, { traceRoot: s.trace_root, toolName: "get_canvas_sequences" });
});

// ============================================================================
// 4.1 + F14-F17 + F36: get_decision_probe — Host reads around a target call/postMessage
// ============================================================================
function matchesExcludeEntry(patterns: string[], iface: string, member: string): boolean {
  if (patterns.length === 0) return false;
  const full = `${iface}.${member}`;
  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    if (p.includes("*")) {
      const re = new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`);
      if (re.test(full) || re.test(iface)) return true;
    } else if (p.includes(".")) {
      if (full === p) return true;
    } else if (iface === p || member === p) {
      return true;
    }
  }
  return false;
}

function summarizeProbeWindow(records: Rec[]): Rec[] {
  const buckets = new Map<string, {
    api: string;
    interface: string;
    member: string;
    count: number;
    first_seq: number;
    last_seq: number;
    sample_value?: unknown;
    sample_args?: unknown;
  }>();
  for (const r of records) {
    const iface = String(r["interface"] || "");
    const member = String(r["member"] || "");
    const api = `${iface}.${member}`;
    const seq = typeof r["seq"] === "number" ? r["seq"] : 0;
    let b = buckets.get(api);
    if (!b) {
      b = {
        api,
        interface: iface,
        member,
        count: 0,
        first_seq: seq,
        last_seq: seq,
        ...(r["value"] !== undefined ? { sample_value: typeof r["value"] === "string" ? truncateText(r["value"], 100) : truncateText(JSON.stringify(r["value"]), 100) } : {}),
        ...(r["args"] !== undefined && (!Array.isArray(r["args"]) || (r["args"] as unknown[]).length > 0)
          ? { sample_args: truncateText(JSON.stringify(r["args"]), 100) }
          : {}),
      };
      buckets.set(api, b);
    }
    b.count += 1;
    if (seq < b.first_seq) b.first_seq = seq;
    if (seq > b.last_seq) b.last_seq = seq;
  }
  return [...buckets.values()].sort((a, b) => b.count - a.count || a.first_seq - b.first_seq);
}

tool(
  "get_decision_probe",
  "Summarize the preceding (and optionally following) N host API reads in the same realm " +
  "(and its spawned Workers) around a target seq or decision event (e.g. Window.postMessage " +
  "matching 'interactiveBegin' or args_path='0.event', args_equals='complete'). " +
  "Defaults to compact detail='summary' (grouped by interface.member, guaranteed <256KB); " +
  "pass detail='full' for per-record timeline, exclude=['Window.get window',...] to filter noise, " +
  "and after_window_size>0 to inspect post-decision calls.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      target_seq: { type: "integer", description: "explicit domtrace seq of the decision call (optional; if omitted, matches member/text/args_path)" },
      member: { type: "string", default: "postMessage", description: "decision call member to locate when target_seq is omitted" },
      text: { type: "string", description: "optional substring match inside raw record or JSON.stringify(args)" },
      args_path: { type: "string", description: "dot-path inside args to match (e.g. '0.event' or '0.type'; auto-parses JSON string args)" },
      args_equals: { description: "expected value at args_path (exact match)" },
      pid: { type: "integer" },
      window_size: { type: "integer", default: 80, description: "number of preceding host reads to inspect (max 300)" },
      after_window_size: { type: "integer", default: 0, description: "optional number of host reads AFTER target_seq to inspect (max 300)" },
      exclude: { type: "array", items: { type: "string" }, description: "exclude noisy APIs e.g. ['Window.get window', 'Window.atob', 'CSS*']" },
      detail: { type: "string", enum: ["summary", "full"], default: "summary", description: "'summary' (default, grouped by interface.member) or 'full' (per-record list)" },
      include_workers: { type: "boolean", default: true, description: "also include reads from Workers spawned by the decision realm" },
    },
  },
)(function getDecisionProbe(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const runPath = path.join(s.trace_root, "run.jsonl");
  if (!fs.existsSync(runPath)) {
    throw new ToolError(`run.jsonl not found under ${s.trace_root}`);
  }
  const wantSeq = args["target_seq"] !== undefined && args["target_seq"] !== null ? Number(args["target_seq"]) : null;
  const wantMember = args["member"] ? String(args["member"]) : "postMessage";
  const wantText = args["text"] ? String(args["text"]) : null;
  const argsPath = args["args_path"] ? String(args["args_path"]) : null;
  const hasArgsEquals = "args_equals" in args && args["args_equals"] !== undefined;
  const argsEquals = args["args_equals"];
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const windowSize = Math.min(Math.max(Number(args["window_size"] || 80), 1), 300);
  const afterWindowSize = Math.min(Math.max(Number(args["after_window_size"] || 0), 0), 300);
  const excludePatterns: string[] = Array.isArray(args["exclude"]) ? args["exclude"].map(String) : [];
  const detailMode: "summary" | "full" = args["detail"] === "full" ? "full" : "summary";
  const includeWorkers = args["include_workers"] !== undefined ? !!args["include_workers"] : true;
  const ctxReg = loadContextRegistry(s.trace_root);

  // Pass 1: find the target decision record
  let targetRec: Rec | null = null;
  streamLines(runPath, (line) => {
    let rec: Rec;
    try { rec = JSON.parse(line) as Rec; } catch { return; }
    const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
    if (wantPid !== null && pid !== wantPid) return;
    if (wantSeq !== null) {
      if (rec["seq"] === wantSeq) {
        targetRec = rec;
        return false;
      }
      return;
    }
    if (rec["member"] !== wantMember) return;
    if (wantText) {
      const argsStr = rec["args"] !== undefined ? JSON.stringify(rec["args"]) : "";
      if (!line.includes(wantText) && !argsStr.includes(wantText)) return;
    }
    if (argsPath) {
      const resolved = resolveDotPath({ args: rec["args"] }, `args.${argsPath}`);
      if (resolved.status !== "ok" && resolved.status !== "null") return;
      if (hasArgsEquals && resolved.value !== argsEquals) return;
    }
    targetRec = rec;
    return false;
  });

  if (!targetRec) {
    throw new ToolError(
      wantSeq !== null
        ? `target_seq ${wantSeq} not found in run.jsonl`
        : `no record matching member='${wantMember}'${wantText ? ` text='${wantText}'` : ""}${argsPath ? ` args_path='${argsPath}'` : ""} in run.jsonl`,
    );
  }

  const tRec = targetRec as Rec;
  const tSeq = typeof tRec["seq"] === "number" ? tRec["seq"] : 0;
  const tTs = typeof tRec["ts"] === "number" ? tRec["ts"] : 0;
  const tPid = typeof tRec["pid"] === "number" ? tRec["pid"] : 0;
  const tInfo = ctxReg.inferForRecord(tRec);
  const tRealmId = tInfo.execution_realm_id || `${tPid}:${tRec["context_id"] || 0}`;

  const allowedRealms = new Set<string>([tRealmId]);
  if (includeWorkers) {
    for (const wi of ctxReg.workersCreatedBy(tRealmId)) {
      if (wi.execution_realm_id) allowedRealms.add(wi.execution_realm_id);
    }
  }

  // Pass 2: collect sliding window before target_seq (and optional window after target_seq)
  const ring: Rec[] = [];
  const afterList: Rec[] = [];

  streamLines(runPath, (line) => {
    let rec: Rec;
    try { rec = JSON.parse(line) as Rec; } catch { return; }
    const seq = typeof rec["seq"] === "number" ? rec["seq"] : 0;
    if (seq === tSeq) return;
    if (seq > tSeq && afterWindowSize === 0) return false;
    if (seq > tSeq && afterList.length >= afterWindowSize) return false;
    const rtype = String(rec["type"] || "");
    if (!rtype || rtype === "trace_init" || rtype === "context_init") return;
    const iface = String(rec["interface"] || "");
    const member = String(rec["member"] || "");
    if (matchesExcludeEntry(excludePatterns, iface, member)) return;

    const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
    const info = ctxReg.inferForRecord(rec);
    const rid = info.execution_realm_id || `${pid}:${rec["context_id"] || 0}`;
    if (!allowedRealms.has(rid)) return;

    const entry: Rec = {
      seq,
      ts: rec["ts"],
      pid,
      realm_id: rid,
      realm_kind: info.realm_kind,
      type: rtype,
      interface: iface,
      member,
      origin_call_id: rec["origin_call_id"] ?? 0,
      ...(rec["value"] !== undefined ? { value: typeof rec["value"] === "string" ? truncateText(rec["value"], 120) : rec["value"] } : {}),
      ...(rec["value_type"] !== undefined ? { value_type: rec["value_type"] } : {}),
      ...(rec["args"] !== undefined ? { args: rec["args"] } : {}),
      ...(rec["arg_types"] !== undefined ? { arg_types: rec["arg_types"] } : {}),
      ...(rec["bufferSummary"] !== undefined ? { bufferSummary: rec["bufferSummary"] } : {}),
      ...(rec["rejected_reason"] !== undefined ? { rejected_reason: rec["rejected_reason"] } : {}),
      ...(rec["exception_detail"] !== undefined ? { exception_detail: rec["exception_detail"] } : {}),
    };
    if (seq < tSeq) {
      ring.push(entry);
      if (ring.length > windowSize) ring.shift();
    } else {
      afterList.push(entry);
    }
  });

  const precedingSummary = summarizeProbeWindow(ring);
  const afterSummary = afterWindowSize > 0 ? summarizeProbeWindow(afterList) : [];

  return makeResult({
    session_id: s.session_id,
    detail: detailMode,
    decision: {
      seq: tSeq,
      ts: tTs,
      pid: tPid,
      realm_id: tRealmId,
      realm_kind: tInfo.realm_kind,
      execution_context_url: tInfo.execution_context_url,
      interface: tRec["interface"],
      member: tRec["member"],
      origin_call_id: tRec["origin_call_id"] ?? 0,
      args: tRec["args"],
      arg_types: tRec["arg_types"],
    },
    included_realms: [...allowedRealms],
    window_size: windowSize,
    returned: ring.length,
    top_preceding_apis: precedingSummary.slice(0, 40),
    ...(detailMode === "full" ? { preceding_reads: ring } : {}),
    ...(afterWindowSize > 0 ? {
      after_window_size: afterWindowSize,
      after_returned: afterList.length,
      top_following_apis: afterSummary.slice(0, 40),
      ...(detailMode === "full" ? { following_reads: afterList } : {}),
    } : {}),
  }, { traceRoot: s.trace_root, toolName: "get_decision_probe" });
});

// ============================================================================
// F19: get_calls_by_func — Query all jscall records & aggregates for a func_id
// ============================================================================
tool(
  "get_calls_by_func",
  "Stream jscall/*.jsonl to retrieve all call and call_aggregate records for a given " +
  "func_id (from get_func_dict / list_scripts / get_call_tree), enriched with function " +
  "name/url/line/column metadata. Supports pid, min_duration_us, since_seq, until_seq, exception_only.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      func_id: { type: "integer", description: "target func_id from dict.jsonl" },
      pid: { type: "integer" },
      min_duration_us: { type: "integer", default: 0 },
      since_seq: { type: "integer" },
      until_seq: { type: "integer" },
      exception_only: { type: "boolean", default: false },
      limit: { type: "integer", default: 100 },
    },
    required: ["func_id"],
  },
)(function getCallsByFunc(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const funcId = Number(args["func_id"]);
  if (!Number.isFinite(funcId)) {
    throw new ToolError("get_calls_by_func requires integer func_id");
  }
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const minDur = Math.max(Number(args["min_duration_us"] || 0), 0);
  const sinceSeq = args["since_seq"] !== undefined && args["since_seq"] !== null ? Number(args["since_seq"]) : null;
  const untilSeq = args["until_seq"] !== undefined && args["until_seq"] !== null ? Number(args["until_seq"]) : null;
  const excOnly = !!args["exception_only"];
  const limit = clampLimit(args["limit"] ?? 100);

  const jscallDir = path.join(s.trace_root, "jscall");
  const jscallFiles = collectLogFiles(s.trace_root, "jscall");
  if (jscallFiles.length === 0) {
    throw new ToolError(`no jscall files under ${jscallDir}`);
  }

  // Load func metadata from dict.jsonl per PID
  const dictByPid = new Map<number, Rec>();
  for (const dp of globSync(path.join(jscallDir, "*.dict.jsonl")).sort()) {
    const fpid = pidFromFilename(dp.replace(".dict.jsonl", ".jsonl"), "jscall");
    if (fpid === null) continue;
    if (wantPid !== null && fpid !== wantPid) continue;
    const fi = new FuncDict(dp).get(funcId);
    if (fi) dictByPid.set(fpid, fi as unknown as Rec);
  }

  const needle = `"func_id":${funcId}`;
  const calls: Rec[] = [];
  const aggregates: Rec[] = [];
  let totalCalls = 0;

  for (const jf of jscallFiles) {
    const fpid = pidFromFilename(jf, "jscall");
    if (wantPid !== null && fpid !== null && fpid !== wantPid) continue;
    streamLines(jf, (line) => {
      if (!line.includes(needle)) return;
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      if (rec["func_id"] !== funcId) return;
      const rtype = String(rec["type"] || "");
      if (rtype === "call_aggregate") {
        aggregates.push(rec);
        return;
      }
      if (rtype !== "call") return;
      const seq = typeof rec["seq"] === "number" ? rec["seq"] : 0;
      if (sinceSeq !== null && seq < sinceSeq) return;
      if (untilSeq !== null && seq > untilSeq) return;
      const dur = typeof rec["duration_us"] === "number" ? rec["duration_us"] : 0;
      if (dur < minDur) return;
      if (excOnly && !rec["exception"]) return;
      totalCalls += 1;
      if (calls.length < limit) {
        calls.push({
          call_id: rec["seq"],
          pid: rec["pid"],
          tid: rec["tid"],
          ts: rec["ts"],
          origin_call_id: rec["origin_call_id"] ?? 0,
          kind: rec["kind"],
          duration_us: dur,
          exception: !!rec["exception"],
          ...(rec["async_origin_call_id"] !== undefined ? {
            async_origin_call_id: rec["async_origin_call_id"],
            async_call_seq: rec["async_call_seq"],
            async_promise_id: rec["async_promise_id"],
          } : {}),
        });
      }
    });
  }

  const funcMeta: Rec = {};
  for (const [p, fi] of dictByPid) funcMeta[String(p)] = fi;

  return makeResult({
    session_id: s.session_id,
    func_id: funcId,
    func_meta_by_pid: funcMeta,
    total_calls_matched: totalCalls,
    returned: calls.length,
    truncated: totalCalls > calls.length,
    calls,
    ...(aggregates.length > 0 ? { aggregates } : {}),
  }, { traceRoot: s.trace_root, toolName: "get_calls_by_func" });
});

// ============================================================================
// F32 / F33 / F34: search_all — Cross-log streaming search (substring/regex + JSONL export)
// ============================================================================
tool(
  "search_all",
  "Cross-log streaming O(1)-memory search across domtrace, jscall, cookie, storage, event, " +
  "wasm, and entropy logs. Supports literal substring or regex=true matching, pid/seq range " +
  "filtering, and optional export_path to dump all matching records (up to 50,000) to JSONL.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      query: { type: "string", description: "substring or regex pattern to search" },
      regex: { type: "boolean", default: false, description: "treat query as a JavaScript RegExp" },
      case_insensitive: { type: "boolean", default: false },
      logs: {
        type: "array",
        items: { type: "string", enum: ["domtrace", "jscall", "algo", "cookie", "storage", "event", "wasm", "entropy"] },
        description: "subset of logs to search (default: all JSONL logs)",
      },
      pid: { type: "integer" },
      since_seq: { type: "integer" },
      until_seq: { type: "integer" },
      limit: { type: "integer", default: 50, description: "max matching records returned in response (up to 500)" },
      export_path: { type: "string", description: "optional absolute or relative path to export all matching JSONL lines (up to 50,000)" },
    },
    required: ["query"],
  },
)(function searchAll(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const query = String(args["query"] || "");
  if (!query) throw new ToolError("search_all requires non-empty query");
  const isRegex = !!args["regex"];
  const ci = !!args["case_insensitive"];
  let re: RegExp | null = null;
  if (isRegex) {
    try {
      re = new RegExp(query, ci ? "i" : "");
    } catch (e) {
      throw new ToolError(`invalid regex '${query}': ${(e as Error).message}`);
    }
  }
  const needleLower = ci ? query.toLowerCase() : query;
  const allLogs = ["domtrace", "jscall", "algo", "cookie", "storage", "event", "wasm", "entropy"];
  const wantLogs: string[] = Array.isArray(args["logs"]) && args["logs"].length > 0
    ? args["logs"].map(String).filter((x) => allLogs.includes(x))
    : allLogs;
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const sinceSeq = args["since_seq"] !== undefined && args["since_seq"] !== null ? Number(args["since_seq"]) : null;
  const untilSeq = args["until_seq"] !== undefined && args["until_seq"] !== null ? Number(args["until_seq"]) : null;
  const limit = clampLimit(args["limit"] ?? 50);
  const exportPath = args["export_path"] ? path.resolve(String(args["export_path"])) : null;
  const exportCap = 50000;

  let exportFd: number | null = null;
  let exportedCount = 0;
  if (exportPath) {
    fs.mkdirSync(path.dirname(exportPath), { recursive: true });
    exportFd = fs.openSync(exportPath, "w");
  }

  const hits: Rec[] = [];
  const countsByLog: Record<string, number> = {};
  let totalHits = 0;
  const maxTotalScanHits = exportFd !== null ? exportCap : limit;

  try {
    for (const logName of wantLogs) {
      if (totalHits >= maxTotalScanHits) break;
      const files = logName === "domtrace"
        ? (fs.existsSync(path.join(s.trace_root, "run.jsonl")) ? [path.join(s.trace_root, "run.jsonl")] : [])
        : collectLogFiles(s.trace_root, logName);
      for (const fp of files) {
        if (totalHits >= maxTotalScanHits) break;
        if (wantPid !== null && logName !== "domtrace") {
          const fpid = pidFromFilename(fp, logName);
          if (fpid !== null && fpid !== wantPid) continue;
        }
        const rel = path.relative(s.trace_root, fp);
        streamLines(fp, (line, off) => {
          const matched = re
            ? re.test(line)
            : (ci ? line.toLowerCase().includes(needleLower) : line.includes(query));
          if (!matched) return;
          let rec: Rec;
          try { rec = JSON.parse(line) as Rec; } catch { return; }
          if (wantPid !== null && rec["pid"] !== wantPid) return;
          if (sinceSeq !== null && (typeof rec["seq"] !== "number" || (rec["seq"] as number) < sinceSeq)) return;
          if (untilSeq !== null && (typeof rec["seq"] !== "number" || (rec["seq"] as number) > untilSeq)) return;

          totalHits += 1;
          countsByLog[logName] = (countsByLog[logName] || 0) + 1;
          if (exportFd !== null && exportedCount < exportCap) {
            fs.writeSync(exportFd, JSON.stringify({ _log: logName, _file: rel, _offset: off, ...rec }) + "\n");
            exportedCount += 1;
          }
          if (hits.length < limit) {
            hits.push({
              _log: logName,
              _file: rel,
              _offset: off,
              seq: rec["seq"],
              ts: rec["ts"],
              pid: rec["pid"],
              type: rec["type"],
              ...(rec["interface"] !== undefined ? { interface: rec["interface"] } : {}),
              ...(rec["member"] !== undefined ? { member: rec["member"] } : {}),
              ...(rec["func_id"] !== undefined ? { func_id: rec["func_id"] } : {}),
              ...(rec["origin_call_id"] !== undefined ? { origin_call_id: rec["origin_call_id"] } : {}),
              ...(rec["value"] !== undefined ? { value: truncateText(typeof rec["value"] === "string" ? rec["value"] : JSON.stringify(rec["value"]), 160) } : {}),
              ...(rec["args"] !== undefined ? { args: truncateText(JSON.stringify(rec["args"]), 160) } : {}),
              ...(rec["exception"] !== undefined ? { exception: truncateText(String(rec["exception"]), 160) } : {}),
            });
          }
          if (totalHits >= maxTotalScanHits) return false;
        });
      }
    }
  } finally {
    if (exportFd !== null) fs.closeSync(exportFd);
  }

  return makeResult({
    session_id: s.session_id,
    query,
    regex: isRegex,
    counts_by_log: countsByLog,
    returned: hits.length,
    total_found: totalHits,
    truncated: totalHits >= maxTotalScanHits,
    ...(exportPath ? { export_path: exportPath, exported_count: exportedCount } : {}),
    hits,
  }, { traceRoot: s.trace_root, toolName: "search_all" });
});

// ============================================================================
// L2: get_object_detail — Offline object/interface provenance, lineage, reflect evidence & declared members
// ============================================================================
tool(
  "get_object_detail",
  "Offline inspection of a host object (by object_id) or WebIDL interface (by interface name) " +
  "using recorded run.jsonl, jscall/*.jsonl reflect records (getPrototypeOf / getOwnPropertyDescriptor / " +
  "getOwnPropertyNames / ownKeys / instanceof / toString), and instrumented_interfaces.json. " +
  "Works on closed sessions without restarting the browser, explicitly reporting 'not_collected' " +
  "for prototype/descriptor/arity details not observed in the trace rather than guessing.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      object_id: { type: "string", description: "16-hex object id from thisObj.id / valueObj.id (optional if interface is set)" },
      interface: { type: "string", description: "WebIDL interface name (e.g. 'WebGL2RenderingContext', 'OffscreenCanvas')" },
      pid: { type: "integer" },
      max_events: { type: "integer", default: 50, maximum: 200 },
    },
  },
)(function getObjectDetail(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const wantObjId = args["object_id"] ? String(args["object_id"]).trim() : null;
  const wantIface = args["interface"] ? String(args["interface"]).trim() : null;
  const wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  const maxEvents = Math.min(Math.max(Number(args["max_events"] || 50), 1), 200);
  if (!wantObjId && !wantIface) {
    throw new ToolError("get_object_detail requires at least one of object_id or interface");
  }

  let detectedClass: string | null = wantIface;
  let createdBy: Rec | null = null;
  let owner: Rec | null = null;
  const memberCounts = new Map<string, number>();
  const sampleInteractions: Rec[] = [];

  // 1. Scan run.jsonl for creation, owner, and member interactions
  const runPath = path.join(s.trace_root, "run.jsonl");
  if (fs.existsSync(runPath)) {
    streamLines(runPath, (line) => {
      if (wantObjId && !line.includes(wantObjId)) return;
      if (!wantObjId && wantIface && !line.includes(wantIface)) return;
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      if (wantPid !== null && pid !== wantPid) return;

      const thisObj = rec["thisObj"] as Rec | undefined;
      const valObj = rec["valueObj"] as Rec | undefined;
      const thisId = thisObj && typeof thisObj["id"] === "string" ? thisObj["id"] : "";
      const valId = valObj && typeof valObj["id"] === "string" ? valObj["id"] : "";
      const iface = String(rec["interface"] || "");
      const member = String(rec["member"] || "");
      const rtype = String(rec["type"] || "");

      if (wantObjId) {
        if (valId === wantObjId && !createdBy) {
          detectedClass = detectedClass || String(valObj?.["class"] || rec["value_type"] || "") || null;
          createdBy = {
            seq: rec["seq"],
            pid,
            type: rtype,
            interface: iface,
            member,
            origin_call_id: rec["origin_call_id"] ?? 0,
            ...(thisId && thisId !== wantObjId ? { owner_object_id: thisId, owner_class: thisObj?.["class"] } : {}),
            ...(rec["args"] !== undefined ? { args: rec["args"] } : {}),
          };
          if (thisId && thisId !== wantObjId) {
            owner = { object_id: thisId, class: thisObj?.["class"] || iface, via: `${iface}.${member}` };
          }
        }
        if (thisId === wantObjId) {
          detectedClass = detectedClass || String(thisObj?.["class"] || iface || "") || null;
          if ((iface === "CanvasRenderingContext2D" || iface === "OffscreenCanvasRenderingContext2D" ||
              iface === "WebGLRenderingContext" || iface === "WebGL2RenderingContext") &&
              member === "get canvas" && valId && !owner) {
            owner = { object_id: valId, class: valObj?.["class"] || "HTMLCanvasElement", via: "get canvas" };
          }
          const mk = `${rtype}:${member}`;
          memberCounts.set(mk, (memberCounts.get(mk) || 0) + 1);
          if (sampleInteractions.length < maxEvents) {
            sampleInteractions.push({
              seq: rec["seq"],
              pid,
              type: rtype,
              interface: iface,
              member,
              ...(rec["args"] !== undefined ? { args: rec["args"] } : {}),
              ...(rec["value_type"] !== undefined ? { value_type: rec["value_type"] } : {}),
              ...(rec["value"] !== undefined ? { value: truncateText(typeof rec["value"] === "string" ? rec["value"] : JSON.stringify(rec["value"]), 120) } : {}),
            });
          }
        }
      } else if (wantIface && iface === wantIface) {
        const mk = `${rtype}:${member}`;
        memberCounts.set(mk, (memberCounts.get(mk) || 0) + 1);
        if (sampleInteractions.length < maxEvents) {
          sampleInteractions.push({
            seq: rec["seq"],
            pid,
            type: rtype,
            member,
            ...(thisId ? { object_id: thisId } : {}),
            ...(rec["value_type"] !== undefined ? { value_type: rec["value_type"] } : {}),
          });
        }
      }
    });
  }

  // 2. Scan jscall/*.jsonl for type:"reflect" observations (getPrototypeOf / getOwnPropertyDescriptor / ownKeys / instanceof / toString)
  const reflectEvidence: Rec[] = [];
  const targetIfaceForReflect = wantIface || detectedClass;
  for (const jf of collectLogFiles(s.trace_root, "jscall")) {
    if (wantPid !== null) {
      const fpid = pidFromFilename(jf, "jscall");
      if (fpid !== null && fpid !== wantPid) continue;
    }
    streamLines(jf, (line) => {
      if (!line.includes('"reflect"')) return;
      if (wantObjId && !line.includes(wantObjId)) {
        if (!targetIfaceForReflect || !line.includes(targetIfaceForReflect)) return;
      } else if (!wantObjId && targetIfaceForReflect && !line.includes(targetIfaceForReflect)) {
        return;
      }
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      if (rec["type"] !== "reflect") return;
      if (wantObjId && rec["target_id"] !== wantObjId && rec["other_id"] !== wantObjId) {
        if (!targetIfaceForReflect || rec["interface"] !== targetIfaceForReflect) return;
      }
      if (reflectEvidence.length < maxEvents) {
        reflectEvidence.push({
          seq: rec["seq"],
          pid: rec["pid"],
          op: rec["op"],
          interface: rec["interface"],
          member: rec["member"],
          target_id: rec["target_id"],
          other_id: rec["other_id"],
          return_value: rec["return_value"],
        });
      }
    });
  }

  // 3. Check instrumented_interfaces.json for declared WebIDL members
  let declaredMembers: string[] | null = null;
  const selftestPath = path.join(s.trace_root, "instrumented_interfaces.json");
  if (targetIfaceForReflect && fs.existsSync(selftestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(selftestPath, "utf8")) as Rec;
      const ifaces = (parsed["interfaces"] || parsed) as Rec;
      const entry = ifaces[targetIfaceForReflect];
      if (Array.isArray(entry)) {
        declaredMembers = entry.map(String);
      } else if (entry && typeof entry === "object" && Array.isArray((entry as Rec)["members"])) {
        declaredMembers = ((entry as Rec)["members"] as unknown[]).map(String);
      }
    } catch { /* ignore */ }
  }

  const hasProtoReflect = reflectEvidence.some((r) => r["op"] === "getPrototypeOf" || r["op"] === "instanceof");
  const hasDescReflect = reflectEvidence.some((r) =>
    r["op"] === "getOwnPropertyDescriptor" || r["op"] === "getOwnPropertyDescriptors");
  const hasToStringReflect = reflectEvidence.some((r) => r["op"] === "toString");

  return makeResult({
    session_id: s.session_id,
    query: { object_id: wantObjId, interface: wantIface, pid: wantPid },
    class_name: detectedClass,
    created_by: createdBy,
    owner: owner ?? { status: "not_collected" },
    coverage: {
      prototype_chain: hasProtoReflect ? "observed_via_reflect" : "not_collected",
      property_descriptors: hasDescReflect ? "observed_via_reflect" : "not_collected",
      native_toString: hasToStringReflect ? "observed_via_reflect" : "not_collected",
      function_arity_length: "not_collected",
      declared_webidl_members: declaredMembers ? "available" : "not_collected",
    },
    ...(declaredMembers ? { declared_members: declaredMembers } : {}),
    observed_members: [...memberCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([member, count]) => ({ member, count })),
    reflect_evidence: reflectEvidence,
    sample_interactions: sampleInteractions,
  }, { traceRoot: s.trace_root, toolName: "get_object_detail" });
});

// ============================================================================
// v0.8.0: slice_algo_trace — Sink-anchored backward slicing of operand-valued
// operators, S-Box table lookups, codec anchors, and Wasm linear memory I/O
// ============================================================================
const DOM_ALGO_BOUNDARY_MEMBERS = new Set([
  "btoa", "atob", "encode", "decode", "encodeInto",
  "digest", "encrypt", "decrypt", "sign", "verify", "importKey", "deriveBits", "deriveKey",
  "getRandomValues", "randomUUID",
  "send", "fetch", "sendBeacon", "set cookie",
]);

const DOM_ALGO_BOUNDARY_INTERFACES = new Set([
  "TextEncoder", "TextDecoder", "SubtleCrypto", "Crypto",
  "XMLHttpRequest", "WebSocket", "Window", "WorkerGlobalScope",
  "DedicatedWorkerGlobalScope", "Document",
]);

function isDomBoundaryRecord(rec: Rec): boolean {
  const iface = String(rec["interface"] || "");
  const member = String(rec["member"] || "");
  if (DOM_ALGO_BOUNDARY_MEMBERS.has(member)) {
    if (member === "send") return iface === "XMLHttpRequest" || iface === "WebSocket";
    if (member === "set cookie") return iface === "Document";
    if (member === "fetch" || member === "btoa" || member === "atob") {
      return DOM_ALGO_BOUNDARY_INTERFACES.has(iface);
    }
    return true;
  }
  return false;
}

function isSinkMatch(rec: Rec, sinkType: string, urlContains: string): boolean {
  const rtype = String(rec["type"] || "");
  const iface = String(rec["interface"] || "");
  const member = String(rec["member"] || "");
  const url = String(rec["url"] || (Array.isArray(rec["args"]) ? rec["args"][0] : "") || "");
  if (urlContains && !url.includes(urlContains)) return false;
  if (rtype === "net_sink") {
    return sinkType === "any" || sinkType === "fetch" || sinkType === "xhr";
  }
  if (rtype === "cookie_sink") {
    return sinkType === "any" || sinkType === "cookie";
  }
  if (rtype === "ws_bind" || (iface === "WebSocket" && member === "send")) {
    return sinkType === "any" || sinkType === "websocket";
  }
  if (iface === "XMLHttpRequest" && member === "send") {
    return sinkType === "any" || sinkType === "xhr";
  }
  if (member === "fetch" && DOM_ALGO_BOUNDARY_INTERFACES.has(iface)) {
    return sinkType === "any" || sinkType === "fetch";
  }
  if (iface === "Document" && member === "set cookie") {
    return sinkType === "any" || sinkType === "cookie";
  }
  return false;
}

tool(
  "slice_algo_trace",
  "Algorithm/pure-compute backward slicer (v0.8.0): anchors on a network/cookie sink " +
  "(via sink_seq_id, HTTP request_key, or sink_type+url_contains) and merges unified-seq " +
  "events across algo/trace_algo_process_*.jsonl (operand-valued Bitwise/Arith/BigInt/Math.imul ops, " +
  "S-Box GetKeyedProperty/SetKeyedProperty lookups, JSON/URI/String/TypedArray/DataView anchors, " +
  "SwitchOnSmiNoFeedback VM dispatch), run.jsonl (btoa/atob/TextEncoder/SubtleCrypto/getRandomValues/XHR/fetch/WS/cookie), " +
  "and wasm/trace_wasm_process_*.jsonl (exported Wasm pre/post Linear Memory snapshots). " +
  "Workflow: start with mode='anchors' to bracket plaintext->compress->encrypt->encode seq range, " +
  "then query mode='ops_and_io' (with filter_vm_noise=true) or mode='wasm_io' on that exact seq window.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      sink_seq_id: { type: "integer", description: "target global seq_id to slice backward from (uses [sink_seq_id - window, sink_seq_id])" },
      request_key: { type: "string", description: "optional HTTP request_key from get_http_flows; auto-resolves (origin_pid, origin_call_id) -> sink_seq_id" },
      sink_type: { type: "string", enum: ["any", "fetch", "xhr", "websocket", "cookie"], default: "any", description: "auto-locate latest matching sink when neither sink_seq_id nor request_key nor since_seq is provided" },
      url_contains: { type: "string", description: "optional URL substring filter when auto-locating sink via sink_type" },
      pid: { type: "integer", description: "optional renderer PID filter (auto-inferred from resolved sink when omitted)" },
      window: { type: "integer", default: 5000, description: "backward seq window size from sink_seq_id (1..500000; default 5000 for ops_and_io/all; for mode='anchors' when omitted, scans all anchors up to sink and returns the latest limit anchors)" },
      since_seq: { type: "integer", description: "explicit lower bound global seq (overrides sink_seq_id - window)" },
      until_seq: { type: "integer", description: "explicit upper bound global seq (overrides sink_seq_id)" },
      mode: {
        type: "string",
        enum: ["anchors", "ops_and_io", "wasm_io", "all"],
        default: "anchors",
        description: "'anchors' (default)=codec/crypto/buffer/wasm/sink boundaries only; 'ops_and_io'=operand-valued ops + S-Box lookups + anchors + wasm_io; 'wasm_io'=Wasm calls & Linear Memory snapshots only; 'all'=includes vm_dispatch",
      },
      filter_vm_noise: {
        type: "boolean",
        default: true,
        description: "collapse repetitive SwitchOnSmiNoFeedback VM dispatch runs and adjacent trivial +/-1 sp-increment noise while keeping all bitwise/imul/S-Box/anchor records",
      },
      op_filter: {
        type: "array",
        items: { type: "string" },
        description: "optional list of op names to keep (e.g. ['BitwiseXor', 'Math.imul', 'GetKeyedProperty', 'JSON.stringify'])",
      },
      func_id: { type: "integer", description: "optional filter by JS dict func_id" },
      call_id: { type: "integer", description: "optional filter by JS call_id / origin_call_id" },
      limit: { type: "integer", default: 200, description: "max events returned per page (1..1000)" },
      cursor: { type: "string", description: "pagination cursor from previous next_cursor" },
    },
  },
)(function sliceAlgoTrace(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const mode = String(args["mode"] || "anchors") as "anchors" | "ops_and_io" | "wasm_io" | "all";
  const filterVmNoise = args["filter_vm_noise"] !== false;
  const hasExplicitWindow = args["window"] !== undefined && args["window"] !== null;
  const hasExplicitSince = args["since_seq"] !== undefined && args["since_seq"] !== null;
  const windowSize = Math.min(Math.max(Number(args["window"] ?? 5000), 1), 500000);
  const anchorFullTail = mode === "anchors" && !hasExplicitWindow && !hasExplicitSince;
  const limit = Math.min(Math.max(Number(args["limit"] ?? 200), 1), 1000);
  const cur = args["cursor"] ? decodeCursor(args["cursor"]) as Rec : {};
  const skip = typeof cur["skip"] === "number" ? cur["skip"] : 0;
  const opFilterSet = Array.isArray(args["op_filter"]) && args["op_filter"].length > 0
    ? new Set(args["op_filter"].map(String))
    : null;
  const wantFuncId = args["func_id"] !== undefined && args["func_id"] !== null ? Number(args["func_id"]) : null;
  const wantCallId = args["call_id"] !== undefined && args["call_id"] !== null ? Number(args["call_id"]) : null;

  let wantPid = args["pid"] !== undefined && args["pid"] !== null ? Number(args["pid"]) : null;
  let resolvedSink: Rec | null = null;
  let untilSeq = args["until_seq"] !== undefined && args["until_seq"] !== null ? Number(args["until_seq"]) : null;
  let sinceSeq = args["since_seq"] !== undefined && args["since_seq"] !== null ? Number(args["since_seq"]) : null;

  const algoPaths = collectLogFiles(s.trace_root, "algo");
  const wasmPaths = collectLogFiles(s.trace_root, "wasm");
  const runPath = path.join(s.trace_root, "run.jsonl");

  // 1. Resolve sink_seq_id from request_key or sink_type if needed
  let targetOriginCallId: number | null = null;
  if (args["request_key"] && untilSeq === null && args["sink_seq_id"] === undefined) {
    const flows = hp.HttpFlows.load(s.trace_root);
    const hit = flows.find(String(args["request_key"]));
    if (!hit) throw new ToolError(`request_key not found: ${args["request_key"]}`);
    const opid = typeof hit["originPid"] === "number" ? hit["originPid"] : 0;
    const oci = typeof hit["originCallId"] === "number" ? hit["originCallId"] : 0;
    if (opid > 0 && wantPid === null) wantPid = opid;
    if (oci > 0) targetOriginCallId = oci;
    resolvedSink = {
      source: "request_key",
      request_key: String(args["request_key"]),
      url: hit["url"],
      method: hit["method"],
      origin_pid: opid,
      origin_call_id: oci,
    };
  }

  if (args["sink_seq_id"] !== undefined && args["sink_seq_id"] !== null) {
    untilSeq = Number(args["sink_seq_id"]);
    if (sinceSeq === null) sinceSeq = anchorFullTail ? 0 : Math.max(0, untilSeq - windowSize);
  } else if (targetOriginCallId !== null) {
    // Match exact net_sink in algo/*.jsonl or fetch/XHR.send in run.jsonl for (wantPid, targetOriginCallId)
    let bestSeq = -1;
    const scanForOrigin = (p: string) => {
      if (!fs.existsSync(p)) return;
      streamLines(p, (line) => {
        if (!line.includes(`"origin_call_id":${targetOriginCallId}`) && !line.includes(`"call_id":${targetOriginCallId}`)) return;
        let rec: Rec;
        try { rec = JSON.parse(line) as Rec; } catch { return; }
        if (wantPid !== null && typeof rec["pid"] === "number" && rec["pid"] !== wantPid) return;
        const rseq = typeof rec["seq"] === "number" ? rec["seq"] : -1;
        if (rseq > bestSeq) {
          bestSeq = rseq;
          resolvedSink = {
            ...(resolvedSink || {}),
            seq: rseq,
            pid: rec["pid"],
            type: rec["type"],
            op: rec["op"] || rec["member"],
            url: rec["url"] || (resolvedSink ? resolvedSink["url"] : undefined),
          };
        }
      });
    };
    for (const p of algoPaths) scanForOrigin(p);
    if (bestSeq < 0) scanForOrigin(runPath);
    if (bestSeq >= 0) {
      untilSeq = bestSeq;
      if (sinceSeq === null) sinceSeq = anchorFullTail ? 0 : Math.max(0, untilSeq - windowSize);
    }
  } else if (sinceSeq === null && untilSeq === null) {
    // Auto-find latest matching sink when sink_type or url_contains is given (or default latest sink)
    const sinkType = String(args["sink_type"] || "any");
    const urlContains = String(args["url_contains"] || "");
    let bestSeq = -1;
    const scanSink = (p: string) => {
      if (!fs.existsSync(p)) return;
      streamLines(p, (line) => {
        if (!line.includes('"net_sink"') && !line.includes('"cookie_sink"') &&
            !line.includes('"ws_bind"') &&
            !line.includes('"send"') && !line.includes('"fetch"') && !line.includes('"set cookie"')) return;
        let rec: Rec;
        try { rec = JSON.parse(line) as Rec; } catch { return; }
        if (wantPid !== null && typeof rec["pid"] === "number" && rec["pid"] !== wantPid) return;
        if (!isSinkMatch(rec, sinkType, urlContains)) return;
        const rseq = typeof rec["seq"] === "number" ? rec["seq"] : -1;
        if (rseq > bestSeq) {
          bestSeq = rseq;
          resolvedSink = {
            source: "auto_sink",
            seq: rseq,
            pid: rec["pid"],
            type: rec["type"],
            interface: rec["interface"],
            member: rec["member"],
            method: rec["method"],
            url: rec["url"] || (Array.isArray(rec["args"]) ? rec["args"][0] : undefined),
            origin_call_id: rec["origin_call_id"],
          };
        }
      });
    };
    for (const p of algoPaths) scanSink(p);
    scanSink(runPath);
    if (bestSeq >= 0) {
      untilSeq = bestSeq;
      sinceSeq = anchorFullTail ? 0 : Math.max(0, untilSeq - windowSize);
      if (wantPid === null && resolvedSink && typeof resolvedSink["pid"] === "number") {
        wantPid = resolvedSink["pid"] as number;
      }
    }
  }

  // Load func_id dictionary per PID for readable enrichment
  const dictCache = new Map<number, FuncDict | null>();
  const getFuncName = (pid: number, funcId: number): { name?: string; url?: string } | null => {
    if (!pid || !funcId) return null;
    if (!dictCache.has(pid)) {
      const dp = path.join(s.trace_root, "jscall", `trace_jscall_process_${pid}.dict.jsonl`);
      dictCache.set(pid, fs.existsSync(dp) ? new FuncDict(dp) : null);
    }
    const fd = dictCache.get(pid);
    const entry = fd ? fd.get(funcId) : null;
    if (!entry) return null;
    return {
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.url ? { url: entry.url } : {}),
    };
  };

  // 2. Collect merged events in [sinceSeq, untilSeq]
  const rawEvents: Rec[] = [];
  const inRange = (rec: Rec): boolean => {
    const p = typeof rec["pid"] === "number" ? rec["pid"] : 0;
    if (wantPid !== null && p !== wantPid) return false;
    const sq = typeof rec["seq"] === "number" ? rec["seq"] : null;
    if (sq !== null) {
      if (sinceSeq !== null && sq < sinceSeq) return false;
      if (untilSeq !== null && sq > untilSeq) return false;
    }
    if (wantFuncId !== null && rec["func_id"] !== wantFuncId) return false;
    if (wantCallId !== null) {
      const cid = rec["call_id"] ?? rec["origin_call_id"];
      if (cid !== wantCallId) return false;
    }
    return true;
  };

  // 2a. algo/*.jsonl
  if (mode !== "wasm_io") {
    for (const p of algoPaths) {
      const fpid = pidFromFilename(p, "algo");
      if (wantPid !== null && fpid !== null && fpid !== wantPid) continue;
      streamLines(p, (line) => {
        let rec: Rec;
        try { rec = JSON.parse(line) as Rec; } catch { return; }
        if (!inRange(rec)) return;
        const rtype = String(rec["type"] || "");
        if (mode === "anchors" && rtype !== "algo_anchor" && rtype !== "net_sink" &&
            rtype !== "cookie_sink" && rtype !== "ws_bind") {
          return;
        }
        if (mode === "ops_and_io" && rtype === "vm_dispatch" && !filterVmNoise) {
          return;
        }
        if (opFilterSet && rtype !== "net_sink" && rtype !== "cookie_sink" && rtype !== "ws_bind") {
          const op = String(rec["op"] || "");
          if (!opFilterSet.has(op)) return;
        }
        const enriched: Rec = { _channel: "algo", ...rec };
        const fid = typeof rec["func_id"] === "number" ? rec["func_id"] : 0;
        const rpid = typeof rec["pid"] === "number" ? rec["pid"] : (fpid || 0);
        const fn = getFuncName(rpid, fid);
        if (fn) enriched["func"] = fn;
        rawEvents.push(enriched);
      });
    }
  }

  // 2b. run.jsonl boundary anchors (btoa/atob/TextEncoder/SubtleCrypto/getRandomValues/XHR/fetch/WS/cookie)
  if (mode !== "wasm_io" && fs.existsSync(runPath)) {
    streamLines(runPath, (line) => {
      if (!line.includes('"btoa"') && !line.includes('"atob"') &&
          !line.includes('"TextEncoder"') && !line.includes('"TextDecoder"') &&
          !line.includes('"SubtleCrypto"') && !line.includes('"getRandomValues"') &&
          !line.includes('"XMLHttpRequest"') && !line.includes('"WebSocket"') &&
          !line.includes('"fetch"') && !line.includes('"set cookie"') && !line.includes('"sendBeacon"')) {
        return;
      }
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      if (!inRange(rec)) return;
      if (!isDomBoundaryRecord(rec)) return;
      const opName = `${String(rec["interface"] || "")}.${String(rec["member"] || "")}`;
      if (opFilterSet && !opFilterSet.has(opName) && !opFilterSet.has(String(rec["member"] || ""))) return;
      rawEvents.push({
        _channel: "domtrace",
        seq: rec["seq"],
        ts: rec["ts"],
        pid: rec["pid"],
        call_id: rec["origin_call_id"],
        type: "dom_anchor",
        op: opName,
        ...(rec["args"] !== undefined ? { args: rec["args"] } : {}),
        ...(rec["value"] !== undefined ? { res: rec["value"] } : {}),
        ...(rec["bufferSummary"] !== undefined ? { bufferSummary: rec["bufferSummary"] } : {}),
        ...(rec["argBuffers"] !== undefined ? { argBuffers: rec["argBuffers"] } : {}),
      });
    });
  }

  // 2c. wasm/*.jsonl (wasm_call with mem_snapshots)
  for (const p of wasmPaths) {
    const fpid = pidFromFilename(p, "wasm");
    if (wantPid !== null && fpid !== null && fpid !== wantPid) continue;
    streamLines(p, (line) => {
      if (!line.includes('"wasm_call"')) return;
      let rec: Rec;
      try { rec = JSON.parse(line) as Rec; } catch { return; }
      if (!inRange(rec)) return;
      const opName = `wasm:${String(rec["export_name"] || rec["func_index"] || "")}`;
      if (opFilterSet && !opFilterSet.has(opName) && !opFilterSet.has("wasm_call")) return;
      rawEvents.push({
        _channel: "wasm",
        seq: rec["seq"],
        ts: rec["ts"],
        pid: rec["pid"],
        call_id: rec["origin_call_id"],
        type: "wasm_io",
        op: opName,
        boundary: rec["boundary"],
        func_index: rec["func_index"],
        sig: rec["sig"],
        args: rec["args"],
        return_value: rec["return_value"],
        ...(rec["mem_snapshots"] !== undefined ? { mem_snapshots: rec["mem_snapshots"] } : {}),
        duration_us: rec["duration_us"],
      });
    });
  }

  // 3. Sort chronologically by unified global seq (fallback ts)
  rawEvents.sort((a, b) => {
    const sa = typeof a["seq"] === "number" ? a["seq"] : Number.MAX_SAFE_INTEGER;
    const sb = typeof b["seq"] === "number" ? b["seq"] : Number.MAX_SAFE_INTEGER;
    if (sa !== sb) return sa - sb;
    return (Number(a["ts"]) || 0) - (Number(b["ts"]) || 0);
  });

  // 4. Optional VM dispatcher noise folding (collapses SwitchOnSmiNoFeedback + adjacent sp++ AddSmi/SubSmi(1))
  let events: Rec[] = rawEvents;
  let vmCollapsedCount = 0;
  if (filterVmNoise && (mode === "ops_and_io" || mode === "all")) {
    const folded: Rec[] = [];
    let pendingDispatchCount = 0;
    let pendingFirstSeq: number | null = null;
    let pendingLastSeq: number | null = null;
    const flushPending = () => {
      if (pendingDispatchCount > 0) {
        if (mode === "all") {
          folded.push({
            type: "vm_dispatch_collapsed",
            collapsed_count: pendingDispatchCount,
            seq_range: [pendingFirstSeq, pendingLastSeq],
          });
        }
        vmCollapsedCount += pendingDispatchCount;
        pendingDispatchCount = 0;
        pendingFirstSeq = null;
        pendingLastSeq = null;
      }
    };
    for (let i = 0; i < rawEvents.length; i++) {
      const ev = rawEvents[i];
      const t = String(ev["type"] || "");
      const op = String(ev["op"] || "");
      const isVmSwitch = t === "vm_dispatch";
      // Detect trivial VM stack-pointer / pc-pointer step: AddSmi/SubSmi with rhs === 1 adjacent to vm_dispatch
      const isTrivialStep =
        t === "algo_op" &&
        (op === "AddSmi" || op === "SubSmi") &&
        ev["rhs"] === 1 &&
        ((i > 0 && rawEvents[i - 1]["type"] === "vm_dispatch") ||
         (i + 1 < rawEvents.length && rawEvents[i + 1]["type"] === "vm_dispatch"));
      if (isVmSwitch || isTrivialStep) {
        const sq = typeof ev["seq"] === "number" ? ev["seq"] : null;
        if (pendingFirstSeq === null) pendingFirstSeq = sq;
        pendingLastSeq = sq;
        pendingDispatchCount++;
      } else {
        flushPending();
        folded.push(ev);
      }
    }
    flushPending();
    events = folded;
  }

  // Summary breakdown
  const countsByType: Record<string, number> = {};
  const countsByOp: Record<string, number> = {};
  for (const ev of events) {
    const t = String(ev["type"] || "unknown");
    countsByType[t] = (countsByType[t] || 0) + 1;
    if (ev["op"]) {
      const o = String(ev["op"]);
      countsByOp[o] = (countsByOp[o] || 0) + 1;
    }
  }
  const topOps = Object.entries(countsByOp)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([op, count]) => ({ op, count }));

  // For mode='anchors' without explicit since_seq/window, return the latest `limit`
  // anchors leading straight into the sink (still chronologically ordered), unless paginated via cursor.
  const effectiveEvents = (anchorFullTail && skip === 0 && events.length > limit)
    ? events.slice(events.length - limit)
    : events;
  const page = effectiveEvents.slice(skip, skip + limit);
  const nextCursor = (!anchorFullTail && skip + limit < events.length)
    ? encodeCursor({ skip: skip + limit, mode })
    : null;

  return makeResult({
    session_id: s.session_id,
    mode,
    pid: wantPid,
    resolved_sink: resolvedSink,
    seq_window: [sinceSeq, untilSeq],
    filter_vm_noise: filterVmNoise,
    vm_noise_collapsed: vmCollapsedCount,
    total_events: events.length,
    returned: page.length,
    counts_by_type: countsByType,
    top_ops: topOps,
    next_cursor: nextCursor,
    truncated: nextCursor !== null,
    events: page,
  }, { traceRoot: s.trace_root, toolName: "slice_algo_trace" });
});

export const getApiFootprint = TOOLS.get("get_api_footprint")!.handler;
export const listScripts = TOOLS.get("list_scripts")!.handler;
export const getRoots = TOOLS.get("get_roots")!.handler;
export const getRootCauses = TOOLS.get("get_root_causes")!.handler;
export const getExceptions = TOOLS.get("get_exceptions")!.handler;
export const diffSessions = TOOLS.get("diff_sessions")!.handler;
export const getMessages = TOOLS.get("get_messages")!.handler;
export const snapshotScripts = TOOLS.get("snapshot_scripts")!.handler;
export const getBlob = TOOLS.get("get_blob")!.handler;
export const getCanvasSequences = TOOLS.get("get_canvas_sequences")!.handler;
export const getDecisionProbe = TOOLS.get("get_decision_probe")!.handler;
export const getCallsByFunc = TOOLS.get("get_calls_by_func")!.handler;
export const searchAll = TOOLS.get("search_all")!.handler;
export const getObjectDetail = TOOLS.get("get_object_detail")!.handler;
export const sliceAlgoTrace = TOOLS.get("slice_algo_trace")!.handler;
