/** http_packet 三层解码（设计文档 §5.3 / MCP-3）——Python 版 1:1 移植。
 *
 * index.jsonl 字段名：内核侧按原版契约 camelCase 落盘（fromCache/
 * fromServiceWorker/originCallId/correlationStatus...）——按原版名读取，
 * 对 MCP 调用方转 snake_case，双名兼容。
 */
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import { globSync } from "../tailer";

export const INDEX_NAME = "index.jsonl";
export const HTTP_PACKET_DIR = "http_packet";
export const WS_FRAMES = "websocket_frames.jsonl";
export const WS_HANDSHAKE = "websocket_handshake.jsonl";

export function httpPacketDir(traceRoot: string): string {
  return path.join(traceRoot, HTTP_PACKET_DIR);
}

export function indexPath(traceRoot: string): string {
  return path.join(httpPacketDir(traceRoot), INDEX_NAME);
}

type Rec = Record<string, unknown>;

function readJsonlFile(p: string): Rec[] {
  const out: Rec[] = [];
  if (!fs.existsSync(p)) return out;
  const data = fs.readFileSync(p);
  let start = 0;
  while (start < data.length) {
    const nl = data.indexOf(0x0a, start);
    const end = nl < 0 ? data.length : nl;
    const line = data.toString("utf8", start, end).trim();
    if (line) {
      try {
        const rec = JSON.parse(line);
        if (rec !== null && typeof rec === "object" && !Array.isArray(rec)) {
          out.push(rec as Rec);
        }
      } catch {
        /* 无效行丢弃 */
      }
    }
    if (nl < 0) break;
    start = nl + 1;
  }
  return out;
}

export function readIndex(traceRoot: string): Rec[] {
  return readJsonlFile(indexPath(traceRoot));
}

// index 行原版（camelCase）→ MCP 设计文档名（snake_case）
const INDEX_ALIASES: Array<[string, string]> = [
  ["requestId", "request_key"],
  ["originCallId", "origin_call_id"],
  ["originPid", "origin_pid"],
  ["correlationStatus", "capture_status"],
  ["responseSha256", "body_sha256"],
  ["requestSha256", "post_sha256"],
  ["startMs", "start_ms"],
  ["endMs", "end_ms"],
  ["durationMs", "duration_ms"],
  ["fromCache", "from_cache"],
  ["fromServiceWorker", "from_service_worker"],
  ["redirectHop", "redirect_hops"],
  ["traceRunId", "origin_trace_run_id"],
  ["netError", "net_error"],
  ["originProcessInstanceId", "origin_process_instance_id"],
  ["originTraceSession", "origin_trace_session"],
];

export function indexRowToFlow(rec: Rec): Rec {
  /** index 行原版字段 → get_http_flows full 行（snake_case，双名并存）。 */
  const row: Rec = { ...rec };
  for (const [src, dst] of INDEX_ALIASES) {
    if (src in rec) row[dst] = rec[src];
  }
  if (!("request_key" in row)) row["request_key"] = rec["requestId"];
  if (!("redirect_hops" in row)) row["redirect_hops"] = rec["redirectHop"] ?? 0;
  row["req_bytes"] = rec["requestBytes"] ?? rec["postBytes"];
  row["resp_bytes"] = rec["bytes"] ?? rec["responseBytes"];
  row["body_sha256"] = rec["responseSha256"];
  if (rec["requestKind"]) row["request_kind"] = rec["requestKind"];
  row["origin"] = "urlloader";
  return row;
}

export function indexRowToCompactFlow(rec: Rec): Rec {
  /** P0-3: 精简 compact 流视图（61 条流 ~18KB；完整字段传 mode='full'）。 */
  const out: Rec = {
    request_key: rec["requestId"],
    method: rec["method"],
    url: rec["url"],
    status: rec["status"],
    duration_ms: rec["durationMs"] ?? null,
  };
  if (rec["originPid"]) out["origin_pid"] = rec["originPid"];
  if (rec["originCallId"]) out["origin_call_id"] = rec["originCallId"];
  if (rec["correlationStatus"] !== undefined && rec["correlationStatus"] !== null) {
    out["capture_status"] = rec["correlationStatus"];
  }
  if (rec["bytes"] !== undefined || rec["responseBytes"] !== undefined) {
    out["resp_bytes"] = rec["bytes"] ?? rec["responseBytes"];
  }
  if (rec["requestKind"]) out["request_kind"] = rec["requestKind"];
  if (rec["contentType"]) out["content_type"] = rec["contentType"];
  if (rec["fromCache"]) out["from_cache"] = true;
  if (rec["fromServiceWorker"]) out["from_service_worker"] = true;
  if (rec["redirectHop"]) out["redirect_hops"] = rec["redirectHop"];
  if (rec["netError"]) out["net_error"] = rec["netError"];
  if (rec["responseSha256"]) out["body_sha256"] = rec["responseSha256"];
  return out;
}

/** P0-4: get_summary 的 http_packet 分区汇总。 */
export function summarizeHttpPackets(traceRoot: string): Rec | null {
  const idx = indexPath(traceRoot);
  if (!fs.existsSync(idx)) return null;
  const rows = readIndex(traceRoot);
  let totalBytes = 0;
  try {
    totalBytes += fs.statSync(idx).size;
  } catch { /* ignore */ }
  const dir = httpPacketDir(traceRoot);
  let packetFilesBytes = 0;
  let packetFileCount = 0;
  try {
    for (const fn of fs.readdirSync(dir)) {
      if (!fn.endsWith(".http_packet.json")) continue;
      packetFileCount += 1;
      try {
        packetFilesBytes += fs.statSync(path.join(dir, fn)).size;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  const statusHist = new Map<string, number>();
  const hostCounts = new Map<string, number>();
  const captureHist = new Map<string, number>();
  const originPids = new Set<number>();
  let minTs = Infinity;
  let maxTs = -Infinity;

  for (const r of rows) {
    const st = String(r["status"] ?? "unknown");
    statusHist.set(st, (statusHist.get(st) || 0) + 1);

    const cs = String(r["correlationStatus"] ?? "unknown");
    captureHist.set(cs, (captureHist.get(cs) || 0) + 1);

    const opid = r["originPid"];
    if (typeof opid === "number" && opid > 0) originPids.add(opid);

    const sMs = r["startMs"];
    const eMs = r["endMs"];
    if (typeof sMs === "number" && sMs > 0) {
      if (sMs < minTs) minTs = sMs;
      if (sMs > maxTs) maxTs = sMs;
    }
    if (typeof eMs === "number" && eMs > 0 && eMs > maxTs) maxTs = eMs;

    const u = String(r["url"] || "");
    let host = "";
    try {
      host = new URL(u).host;
    } catch {
      host = u.slice(0, 48);
    }
    if (host) hostCounts.set(host, (hostCounts.get(host) || 0) + 1);
  }

  const toSortedObj = (m: Map<string, number>, cap = 50): Rec => {
    const o: Rec = {};
    [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, cap)
      .forEach(([k, v]) => { o[k] = v; });
    return o;
  };

  return {
    packets: rows.length,
    packet_files: packetFileCount,
    total_bytes: totalBytes + packetFilesBytes,
    index_bytes: totalBytes,
    status_histogram: toSortedObj(statusHist),
    by_host: toSortedObj(hostCounts, 30),
    capture_status_histogram: toSortedObj(captureHist),
    origin_pid_set: [...originPids].sort((a, b) => a - b),
    ts_range: minTs <= maxTs ? [minTs, maxTs] : null,
    index_file: idx,
  };
}

export interface HttpFlowsFilter {
  url_contains?: string;
  method?: string;
  status?: number[];
  from_cache?: boolean;
  from_service_worker?: boolean;
  origin_call_id?: number;
}

export class HttpFlows {
  traceRoot: string;
  rows: Rec[];

  constructor(traceRoot: string, rows: Rec[]) {
    this.traceRoot = traceRoot;
    this.rows = rows;
  }

  static load(traceRoot: string): HttpFlows {
    return new HttpFlows(traceRoot, readIndex(traceRoot));
  }

  filter(filters?: HttpFlowsFilter, mode: "compact" | "full" = "compact"): Rec[] {
    const fl = filters || {};
    const out: Rec[] = [];
    for (const r of this.rows) {
      if (fl.url_contains && !String(r["url"] || "").includes(fl.url_contains)) continue;
      if (fl.method && r["method"] !== fl.method) continue;
      if (fl.status && !fl.status.includes(r["status"] as number)) continue;
      if (fl.from_cache !== undefined && !!r["fromCache"] !== fl.from_cache) continue;
      if (fl.from_service_worker !== undefined &&
          !!r["fromServiceWorker"] !== fl.from_service_worker) continue;
      if (fl.origin_call_id !== undefined && r["originCallId"] !== fl.origin_call_id) continue;
      out.push(mode === "full" ? indexRowToFlow(r) : indexRowToCompactFlow(r));
    }
    return out;
  }

  find(requestKey: string): Rec | null {
    for (const r of this.rows) {
      if (r["requestId"] === requestKey) return r;
    }
    return null;
  }
}

export function packetFilePath(traceRoot: string, fileName: string): string {
  return path.join(httpPacketDir(traceRoot), path.basename(fileName));
}

export function readPacket(traceRoot: string, fileName: string): Rec | null {
  /** 每包 json（http_packet.v1）读取；目录扫描兜底。 */
  let p = packetFilePath(traceRoot, fileName);
  if (!fs.existsSync(p)) {
    const cands = globSync(path.join(httpPacketDir(traceRoot), "*" + path.basename(fileName)));
    if (cands.length === 0) return null;
    p = cands[0];
  }
  try {
    const rawBuf = fs.readFileSync(p);
    const utf8Str = rawBuf.toString("utf8");
    const hasInvalidUtf8 = utf8Str.includes("\ufffd");
    const rec = JSON.parse(hasInvalidUtf8 ? rawBuf.toString("latin1") : utf8Str);
    if (rec !== null && typeof rec === "object" && !Array.isArray(rec)) {
      const r = rec as Rec;
      if (hasInvalidUtf8) r["_parsed_latin1"] = true;
      return r;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveEncoding(pkt: Rec, rb: Rec): string {
  const respHdrs = pkt["responseHeaders"];
  let encoding = "";
  if (Array.isArray(respHdrs)) {
    for (const h of respHdrs) {
      if (h && typeof h === "object" &&
          String((h as Rec)["name"] || "").toLowerCase() === "content-encoding") {
        encoding = String((h as Rec)["value"] || "").toLowerCase().trim();
        break;
      }
    }
  } else if (respHdrs && typeof respHdrs === "object") {
    for (const [hk, hv] of Object.entries(respHdrs as Rec)) {
      if (hk.toLowerCase() === "content-encoding" && hv) {
        encoding = String(hv).toLowerCase().trim();
        break;
      }
    }
  }
  if (!encoding && Array.isArray(rb["compressionEncodings"]) &&
      rb["compressionEncodings"].length > 0) {
    encoding = String(rb["compressionEncodings"][0]).toLowerCase().trim();
  }
  return encoding;
}

function tryDecompress(rawBuf: Buffer, encoding: string): { buf: Buffer; from: string | null } {
  try {
    const zstdMagic = rawBuf.length >= 4 && rawBuf[0] === 0x28 && rawBuf[1] === 0xb5 &&
      rawBuf[2] === 0x2f && rawBuf[3] === 0xfd;
    const zstdFn = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer })
      .zstdDecompressSync;
    if ((encoding.includes("zstd") || zstdMagic) && typeof zstdFn === "function") {
      return { buf: zstdFn(rawBuf), from: "zstd" };
    }
    if (encoding.includes("br")) {
      return { buf: zlib.brotliDecompressSync(rawBuf), from: "br" };
    }
    if (encoding.includes("gzip") || (rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b)) {
      return { buf: zlib.gunzipSync(rawBuf), from: "gzip" };
    }
    if (encoding.includes("deflate")) {
      return { buf: zlib.inflateSync(rawBuf), from: "deflate" };
    }
  } catch {
    /* 解压失败时保留原始字节 */
  }
  return { buf: rawBuf, from: null };
}

export type BodyMode = "text" | "base64" | "none" | "save";

/** 解析单包响应体为统一明文/字节缓冲（一次解压，供 packetDetail 与 snapshot_scripts 复用）。 */
export function resolveResponseBodyBuffer(pkt: Rec, rb: Rec): {
  buf: Buffer | null;
  text: string | null;
  base64Raw: string | null;
  decompressedFrom: string | null;
} {
  const encoding = resolveEncoding(pkt, rb);
  const b64 = typeof rb["base64"] === "string" && rb["base64"].length > 0 ? rb["base64"] : null;

  // 1. 内核已解压的明文优先
  if (rb["decompressedText"] !== undefined && rb["decompressedText"] !== null) {
    const dt = String(rb["decompressedText"]);
    return {
      buf: Buffer.from(dt, "utf8"),
      text: dt,
      base64Raw: b64,
      decompressedFrom: encoding || "kernel",
    };
  }

  // 2. base64 字节解码并按需解压（含 zstd/br/gzip/deflate）
  if (b64) {
    try {
      let rawBuf: Buffer = Buffer.from(b64, "base64");
      let from: string | null = null;
      if (rb["isContentEncoded"] !== false && (encoding || (rawBuf.length >= 4 && rawBuf[0] === 0x28 && rawBuf[1] === 0xb5))) {
        const dec = tryDecompress(rawBuf, encoding);
        rawBuf = dec.buf;
        from = dec.from;
      }
      return {
        buf: rawBuf,
        text: rawBuf.toString("utf8"),
        base64Raw: b64,
        decompressedFrom: from,
      };
    } catch {
      /* fallback to text */
    }
  }

  // 3. 纯 text 字段（含 latin1 容错）
  if (rb["text"] !== undefined && rb["text"] !== null) {
    let text = String(rb["text"]);
    let from: string | null = null;
    if (pkt["_parsed_latin1"] && rb["isContentEncoded"] !== false) {
      const rawBuf = Buffer.from(text, "latin1");
      const dec = tryDecompress(rawBuf, encoding || "br");
      if (dec.from) {
        from = dec.from;
        text = dec.buf.toString("utf8");
      }
    }
    return {
      buf: Buffer.from(text, "utf8"),
      text,
      base64Raw: b64,
      decompressedFrom: from,
    };
  }

  return { buf: null, text: null, base64Raw: b64, decompressedFrom: null };
}

export function sliceUtf8Bytes(str: string, maxBytes: number): {
  text: string;
  returnedBytes: number;
  totalBytes: number;
  truncated: boolean;
} {
  const buf = Buffer.from(str, "utf8");
  const totalBytes = buf.length;
  if (totalBytes <= maxBytes) {
    return { text: str, returnedBytes: totalBytes, totalBytes, truncated: false };
  }
  let cut = Math.max(0, maxBytes);
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) {
    cut--;
  }
  return {
    text: buf.subarray(0, cut).toString("utf8"),
    returnedBytes: cut,
    totalBytes,
    truncated: cut < totalBytes,
  };
}

function sliceBase64Aligned(b64: string, maxBytes: number): {
  base64: string;
  returnedChars: number;
  totalChars: number;
  truncated: boolean;
} {
  const totalChars = b64.length;
  if (totalChars <= maxBytes) {
    return { base64: b64, returnedChars: totalChars, totalChars, truncated: false };
  }
  const cut = Math.max(0, Math.floor(maxBytes / 4) * 4);
  return {
    base64: b64.slice(0, cut),
    returnedChars: cut,
    totalChars,
    truncated: cut < totalChars,
  };
}

export interface PacketDetailOptions {
  requestBodyMode?: BodyMode;
  requestBodyMaxBytes?: number;
  saveRequestTo?: string;
}

export function packetDetail(
  traceRoot: string,
  indexRec: Rec,
  includeBody = true,
  bodyMaxBytes = 16384,
  bodyMode?: BodyMode,
  saveTo?: string,
  opts?: PacketDetailOptions,
): Rec {
  const mode: BodyMode = bodyMode ?? (includeBody ? "text" : "none");
  const reqBodyMode: BodyMode = opts?.requestBodyMode ?? "text";
  const reqMaxBytes = Math.min(
    Math.max(opts?.requestBodyMaxBytes !== undefined ? opts.requestBodyMaxBytes : bodyMaxBytes, 0),
    65536,
  );
  const detail = indexRowToCompactFlow(indexRec);
  const pkt = readPacket(traceRoot, String(indexRec["file"] || ""));
  if (pkt !== null) {
    const params = (pkt["params"] || {}) as Rec;
    const rb = (pkt["responseBody"] || {}) as Rec;
    const meta = (pkt["meta"] || {}) as Rec;
    if ("url" in pkt) detail["url"] = pkt["url"];
    if ("method" in pkt) detail["method"] = pkt["method"];
    if ("status" in pkt) detail["status"] = pkt["status"];
    detail["request"] = {
      url: pkt["url"],
      method: pkt["method"],
      headers: pkt["requestHeaders"],
    };
    detail["response"] = {
      status: pkt["status"],
      headers: pkt["responseHeaders"],
      status_text: meta["statusText"],
      http_version: meta["httpVersion"],
    };
    const pObj: Rec = {};
    if (params["query"]) pObj["query"] = params["query"];

    // F2: Explicit request body control (text|base64|none|save) + UTF-8 byte-safe slicing + mandatory truncation metadata
    const hasPostText = typeof params["postText"] === "string" && (params["postText"] as string).length > 0;
    const hasPostBody = typeof params["postBody"] === "string" && (params["postBody"] as string).length > 0;
    const hasPostB64 = typeof params["postBodyBase64"] === "string" && (params["postBodyBase64"] as string).length > 0;
    const rawPostStr = hasPostText
      ? String(params["postText"])
      : (hasPostBody ? String(params["postBody"]) : null);
    const rawPostBuf: Buffer | null = hasPostB64
      ? Buffer.from(String(params["postBodyBase64"]), "base64")
      : (rawPostStr !== null ? Buffer.from(rawPostStr, "utf8") : null);
    const declaredPostBytes = typeof params["postBytes"] === "number" ? (params["postBytes"] as number) : null;
    const totalPostBytes = declaredPostBytes ?? (rawPostBuf ? rawPostBuf.length : 0);

    if (params["postBytes"] !== undefined) pObj["post_bytes"] = params["postBytes"];
    if (params["postSha256"]) pObj["post_sha256"] = params["postSha256"];
    if (rawPostBuf !== null || declaredPostBytes !== null) {
      pObj["post_total_bytes"] = totalPostBytes;
      pObj["request_body_mode"] = reqBodyMode;
    }

    if (reqBodyMode === "save" && rawPostBuf !== null) {
      const reqKey = String(indexRec["requestId"] || "req").replace(/[^a-zA-Z0-9_.-]/g, "_");
      const outPath = opts?.saveRequestTo
        ? path.resolve(opts.saveRequestTo)
        : path.join(traceRoot, "_saved_bodies", `${reqKey}_req.bin`);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, rawPostBuf);
      pObj["post_saved_path"] = outPath;
      pObj["post_saved_bytes"] = rawPostBuf.length;
      pObj["post_text_truncated"] = false;
      pObj["post_returned_bytes"] = 0;
    } else if (reqBodyMode === "base64" && rawPostBuf !== null) {
      const fullB64 = hasPostB64 ? String(params["postBodyBase64"]) : rawPostBuf.toString("base64");
      const sl = sliceBase64Aligned(fullB64, reqMaxBytes);
      pObj["post_body_base64"] = sl.base64;
      pObj["post_base64_truncated"] = sl.truncated;
      pObj["post_returned_bytes"] = Math.floor(sl.returnedChars * 3 / 4);
      pObj["post_text_truncated"] = sl.truncated;
    } else if (reqBodyMode === "text") {
      if (hasPostText) {
        const sl = sliceUtf8Bytes(String(params["postText"]), reqMaxBytes);
        pObj["post_text"] = sl.text;
        pObj["post_text_truncated"] = sl.truncated || (declaredPostBytes !== null && sl.returnedBytes < declaredPostBytes);
        pObj["post_returned_bytes"] = sl.returnedBytes;
      } else if (hasPostBody) {
        const sl = sliceUtf8Bytes(String(params["postBody"]), reqMaxBytes);
        pObj["post_body"] = sl.text;
        pObj["post_text_truncated"] = sl.truncated || (declaredPostBytes !== null && sl.returnedBytes < declaredPostBytes);
        pObj["post_returned_bytes"] = sl.returnedBytes;
      } else if (hasPostB64) {
        pObj["post_body_binary"] = true;
        pObj["post_text_truncated"] = false;
        pObj["post_returned_bytes"] = 0;
      }
      if (params["postJson"] !== undefined) {
        if (params["postJson"] !== null && typeof params["postJson"] === "string") {
          const sl = sliceUtf8Bytes(String(params["postJson"]), reqMaxBytes);
          pObj["post_json"] = sl.text;
          if (sl.truncated) pObj["post_json_truncated"] = true;
        } else {
          pObj["post_json"] = params["postJson"];
        }
      }
      if (params["postForm"]) pObj["post_form"] = params["postForm"];
    } else if (reqBodyMode === "none" && (rawPostBuf !== null || declaredPostBytes !== null)) {
      pObj["post_text_truncated"] = false;
      pObj["post_returned_bytes"] = 0;
    }
    detail["params"] = pObj;
    detail["timing"] = {
      start_ms: meta["startMs"],
      end_ms: meta["endMs"],
      duration_ms: meta["durationMs"],
    };
    const rc = ((pkt["redirectChain"] as Rec[] | undefined) || []).map((h) => ({
      from: h["from"], to: h["to"], status: h["status"],
    }));
    detail["redirect_chain"] = rc.length > 0
      ? rc
      : ((meta["redirectChain"] as unknown[] | undefined) || []);
    detail["initiator"] = meta["initiator"];
    if ("securityState" in meta) detail["security_state"] = meta["securityState"];
    if ("netError" in meta) detail["net_error"] = meta["netError"];
    detail["devtools_request_id"] = meta["devtoolsRequestId"];

    if (mode !== "none") {
      const body: Rec = {
        mode,
        kind: rb["kind"],
        content_type: rb["contentType"],
        charset: rb["charset"],
        bytes: rb["bytes"],
        transferred_size: rb["transferredSize"],
        sha256: rb["sha256"],
        truncated: rb["truncated"],
        is_content_encoded: rb["isContentEncoded"],
      };
      if (Array.isArray(rb["compressionEncodings"])) {
        body["compression_encodings"] = rb["compressionEncodings"];
      }
      const resolved = resolveResponseBodyBuffer(pkt, rb);
      if (resolved.decompressedFrom) {
        body["decompressed_from"] = resolved.decompressedFrom;
      }

      if (mode === "save") {
        const reqKey = String(indexRec["requestId"] || "body").replace(/[^a-zA-Z0-9_.-]/g, "_");
        const outPath = saveTo
          ? path.resolve(saveTo)
          : path.join(traceRoot, "_saved_bodies", `${reqKey}.bin`);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        const outBuf = resolved.buf || Buffer.alloc(0);
        fs.writeFileSync(outPath, outBuf);
        body["saved_path"] = outPath;
        body["saved_bytes"] = outBuf.length;
      } else if (mode === "base64") {
        const b64Out = resolved.base64Raw ?? (resolved.buf ? resolved.buf.toString("base64") : "");
        const sl = sliceBase64Aligned(b64Out, bodyMaxBytes);
        body["base64"] = sl.base64;
        body["base64_truncated"] = sl.truncated;
        body["returned_chars"] = sl.returnedChars;
      } else {
        // mode === "text": 单份明文输出（按 UTF-8 字节边界安全截断）
        if (resolved.text !== null) {
          const sl = sliceUtf8Bytes(resolved.text, bodyMaxBytes);
          body["text"] = sl.text;
          body["text_truncated"] = sl.truncated;
          body["returned_bytes"] = sl.returnedBytes;
          body["text_total_bytes"] = sl.totalBytes;
          body["text_total_chars"] = resolved.text.length;
        } else {
          body["text"] = null;
        }
      }
      detail["response_body"] = body;
    }
  } else {
    detail["packet_file_missing"] = indexRec["file"];
  }
  return detail;
}

// ---------------------------------------------------------------- WebSocket
export function readWsFrames(traceRoot: string): Rec[] {
  return readJsonlFile(path.join(traceRoot, WS_FRAMES));
}

export function readWsHandshakes(traceRoot: string): Rec[] {
  return readJsonlFile(path.join(traceRoot, WS_HANDSHAKE));
}

export function wsFrameRow(rec: Rec): Rec {
  /** ws_frame.v1 原版字段 → get_websocket_frames 行（snake_case 转出）。 */
  return {
    seq: rec["seq"],
    ts: rec["ts"],
    pid: rec["pid"],
    direction: rec["dir"] === "outgoing" ? "send" : "recv",
    dir: rec["dir"],
    serial: rec["serial"],
    url: rec["url"],
    opcode: rec["opcode"],
    fin: rec["fin"],
    mask_bit: rec["mask_bit"],
    payload_len: rec["payload_len"],
    captured_len: rec["captured_len"],
    truncated: rec["truncated"],
    payload_b64: rec["payload_b64"],
    origin: "urlloader",
  };
}

export function hasHttpPacket(traceRoot: string): boolean {
  return fs.existsSync(indexPath(traceRoot));
}
