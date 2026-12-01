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
  /** index 行原版字段 → get_http_flows 行（snake_case，双名并存）。 */
  const row: Rec = { ...rec };
  for (const [src, dst] of INDEX_ALIASES) {
    if (src in rec) row[dst] = rec[src];
  }
  if (!("request_key" in row)) row["request_key"] = rec["requestId"];
  if (!("redirect_hops" in row)) row["redirect_hops"] = rec["redirectHop"] ?? 0;
  row["req_bytes"] = rec["requestBytes"] ?? rec["postBytes"];
  row["resp_bytes"] = rec["bytes"] ?? rec["responseBytes"];
  row["body_sha256"] = rec["responseSha256"];
  row["origin"] = "urlloader";
  return row;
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

  filter(filters?: HttpFlowsFilter): Rec[] {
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
      out.push(indexRowToFlow(r));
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

export function packetDetail(
  traceRoot: string,
  indexRec: Rec,
  includeBody = true,
  bodyMaxBytes = 16384,
): Rec {
  const detail = indexRowToFlow(indexRec);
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
    detail["params"] = {
      query: params["query"],
      post_text: params["postText"],
      post_json: params["postJson"],
      post_form: params["postForm"],
      post_bytes: params["postBytes"],
      post_sha256: params["postSha256"],
    };
    if (params["postBody"]) {
      (detail["params"] as Rec)["post_body"] = params["postBody"];
    }
    if (params["postBodyBase64"]) {
      (detail["params"] as Rec)["post_body_base64"] = params["postBodyBase64"];
    }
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
    if (includeBody) {
      const body: Rec = {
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
      if (rb["decompressedText"] !== undefined && rb["decompressedText"] !== null) {
        const dt = String(rb["decompressedText"]);
        body["decompressed_text"] = dt.slice(0, bodyMaxBytes);
        body["decompressed_text_truncated"] = dt.length > bodyMaxBytes;
      }
      const encoding = resolveEncoding(pkt, rb);
      if (rb["base64"]) {
        const b64 = String(rb["base64"]);
        body["base64"] = b64.slice(0, bodyMaxBytes);
        body["base64_truncated"] = b64.length > bodyMaxBytes;
        try {
          let rawBuf: Buffer = Buffer.from(b64, "base64");
          if (encoding && rb["isContentEncoded"] !== false) {
            const dec = tryDecompress(rawBuf, encoding);
            rawBuf = dec.buf;
            if (dec.from) body["decompressed_from"] = dec.from;
          }
          const previewText = rawBuf.subarray(0, bodyMaxBytes).toString("utf8");
          body["decoded_preview"] = previewText;
          if ((rb["text"] === undefined || rb["text"] === null) && body["decompressed_from"]) {
            body["text"] = previewText;
            body["text_truncated"] = rawBuf.length > bodyMaxBytes;
          }
        } catch {
          body["decoded_preview"] = null;
        }
      }
      if (rb["text"] !== undefined && rb["text"] !== null) {
        let text = String(rb["text"]);
        if (pkt["_parsed_latin1"] && rb["isContentEncoded"] !== false) {
          const rawBuf = Buffer.from(text, "latin1");
          const dec = tryDecompress(rawBuf, encoding || "br");
          if (dec.from) {
            body["decompressed_from"] = dec.from;
            text = dec.buf.toString("utf8");
          }
        }
        body["text"] = text.slice(0, bodyMaxBytes);
        body["text_truncated"] = text.length > bodyMaxBytes;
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
