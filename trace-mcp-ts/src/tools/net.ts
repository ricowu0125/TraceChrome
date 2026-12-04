/** 网络类 tools（设计文档 §4.3）——Python 版 1:1 移植。
 *
 * MCP-3：URLLoader 直读为主源；CDP Network 域 backend="cdp" 显式兜底。
 */
import * as fs from "fs";
import * as path from "path";
import * as hp from "../decoders/httpacket";
import { loadContextRegistry, enrichRecordWithRealm } from "../decoders/context";
import {
  ToolError, clampLimit, decodeCursor, encodeCursor, makeResult, tool, TOOLS,
  applyWhere, projectItems, projectObject,
} from "./common";
import { getMgr, sessionOf, cdpFor } from "./control";
import type { Session } from "../session";

type Args = Record<string, any>;
type Rec = Record<string, unknown>;

function directOrCdp(s: Session, backend?: string | null):
    ["urlloader", null] | ["cdp", import("../cdp").CdpClient] {
  /** 显式 backend=cdp 或直读文件不存在 → CDP 兜底。 */
  if (backend === "cdp") {
    return ["cdp", cdpFor(s)];
  }
  if (hp.hasHttpPacket(s.trace_root)) {
    return ["urlloader", null];
  }
  return ["cdp", cdpFor(s)];
}

function shannonEntropy(s: string): number {
  if (!s.length) return 0;
  const sample = s.length > 4096 ? s.slice(0, 4096) : s;
  const freq = new Map<number, number>();
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    freq.set(c, (freq.get(c) || 0) + 1);
  }
  let h = 0;
  const inv = 1 / sample.length;
  for (const cnt of freq.values()) {
    const p = cnt * inv;
    h -= p * Math.log2(p);
  }
  return h;
}

function detectEncryptedBody(bodyObj: unknown, contentType = ""): boolean {
  if (!bodyObj || typeof bodyObj !== "object") return false;
  const bo = bodyObj as Rec;
  const ct = contentType.toLowerCase();
  if (ct.includes("javascript") || ct.includes("ecmascript") || ct.includes("html") ||
      ct.includes("css") || ct.includes("image/") || ct.includes("font/") || ct.includes("wasm")) {
    return false;
  }
  const text = typeof bo["text"] === "string" ? bo["text"] : "";
  if (text.length < 64) {
    if (bo["kind"] === "base64" && typeof bo["bytes"] === "number" && (bo["bytes"] as number) >= 64) {
      return !ct.includes("image/") && !ct.includes("font/") && !ct.includes("audio/") && !ct.includes("video/");
    }
    return false;
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith("<")) {
    try {
      JSON.parse(trimmed);
      return false;
    } catch { /* continue checking */ }
  }
  const wsRatio = (trimmed.match(/\s/g)?.length || 0) / trimmed.length;
  const ent = shannonEntropy(trimmed);
  return wsRatio < 0.02 && ent >= 4.7;
}

tool(
  "get_http_flows",
  "Flow-level HTTP list (redirect chains aggregated). Default mode='compact' " +
  "outputs lean essential columns (request_key/method/url/status/duration_ms/" +
  "origin_pid/origin_call_id/capture_status/realm_kind) so 60+ flows stay <15KB. " +
  "Supports filters (url_contains/url_regex/method/status/origin_call_id), fields/where/max_bytes_per_field; pass mode='full' for all raw index fields.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      backend: { type: "string", enum: ["urlloader", "cdp"] },
      filters: {
        type: "object",
        properties: {
          url_contains: { type: "string" },
          url_regex: { type: "string", description: "regex pattern matched against flow url" },
          method: { type: "string" },
          status: { type: "array", items: { type: "integer" } },
          from_cache: { type: "boolean" },
          from_service_worker: { type: "boolean" },
          origin_call_id: { type: "integer" },
        },
      },
      where: { type: "object", description: "generic field filter (exact / {contains} / {regex} / {in} / {gte,lte,ne})" },
      fields: { type: "array", items: { type: "string" }, description: "project only these fields" },
      max_bytes_per_field: { type: "integer", description: "clamp individual field values to N UTF-8 bytes" },
      cursor: { type: "string" },
      limit: { type: "integer", default: 50 },
      mode: { type: "string", enum: ["compact", "full"], default: "compact" },
    },
  },
)(async function getHttpFlows(this: void, args: Args, mgr?: any): Promise<Rec> {
  const s = sessionOf(args, mgr || getMgr());
  const [source, cli] = directOrCdp(s, args["backend"]);
  const filters = args["filters"] || {};
  let urlRegex: RegExp | null = null;
  if (filters["url_regex"]) {
    try {
      urlRegex = new RegExp(String(filters["url_regex"]));
    } catch (e) {
      throw new ToolError(`invalid filters.url_regex: ${(e as Error).message}`);
    }
  }
  const mode: "compact" | "full" = args["mode"] === "full" ? "full" : "compact";
  const where = args["where"] as Record<string, any> | undefined;
  const fields = args["fields"] as string[] | undefined;
  const maxBytesPerField = args["max_bytes_per_field"] as number | undefined;
  const limit = clampLimit(args["limit"]);
  const cur = args["cursor"] ? decodeCursor(args["cursor"]) as Rec : {};
  const skip = (cur["skip"] as number) || 0;

  if (source === "urlloader") {
    const ctxReg = loadContextRegistry(s.trace_root);
    let out: Rec[] = hp.HttpFlows.load(s.trace_root)
      .filter(filters as hp.HttpFlowsFilter, mode)
      .map((row): Rec => {
        const hasOriginCall = typeof row["origin_call_id"] === "number" && (row["origin_call_id"] as number) > 0;
        const reqKind = String(row["request_kind"] || "");
        if ((row["origin_pid"] as number) > 0) {
          const resolved = ctxReg.resolveHttpFlowRealm(row);
          const conf = hasOriginCall ? "kernel_exact" : "inferred";
          if (mode === "full") {
            return {
              ...row,
              correlation_confidence: conf,
              realm_kind: resolved.realm_kind,
              execution_context_url: resolved.execution_context_url,
              frame_url: resolved.frame_url,
              execution_realm_id: resolved.execution_realm_id,
              execution_context_id: resolved.execution_context_id,
              realm_resolution: resolved.realm_resolution,
              ...(resolved.creator_realm_kind
                ? {
                    creator_realm_kind: resolved.creator_realm_kind,
                    creator_context_url: resolved.creator_context_url,
                    creator_realm_id: resolved.creator_realm_id,
                  }
                : {}),
            };
          }
          return {
            ...row,
            correlation_confidence: conf,
            realm_kind: resolved.realm_kind,
            ...(resolved.execution_context_id ? { execution_context_id: resolved.execution_context_id } : {}),
            ...(resolved.creator_realm_kind ? { creator_realm_kind: resolved.creator_realm_kind } : {}),
            ...(resolved.realm_resolution.startsWith("ambiguous") ? { realm_resolution: resolved.realm_resolution } : {}),
          };
        }
        return {
          ...row,
          correlation_confidence: "none",
          correlation_missing_reason: reqKind === "navigation"
            ? "navigation_request"
            : (reqKind === "browser_or_background" ? "browser_or_background_request" : "no_renderer_origin_call_id"),
        };
      });
    if (urlRegex) {
      out = out.filter((row) => urlRegex!.test(String(row["url"] || "")));
    }
    out = applyWhere(out, where);
    const page = projectItems(out.slice(skip, skip + limit), fields, maxBytesPerField);
    const nextCursor = skip + limit < out.length
      ? encodeCursor({ skip: skip + limit, log: "http_flows" })
      : null;
    return makeResult({
      session_id: s.session_id,
      origin: "urlloader",
      mode,
      flows: page,
      total: out.length,
      next_cursor: nextCursor,
      truncated: nextCursor !== null,
    }, { traceRoot: s.trace_root, toolName: "get_http_flows" });
  }

  const c = cli!;
  await c.enableNetwork();
  const flows = c.flowsSnapshot();
  const out: Rec[] = [];
  for (const f of flows) {
    if (filters["url_contains"] && !String(f["url"] || "").includes(filters["url_contains"])) continue;
    if (urlRegex && !urlRegex.test(String(f["url"] || ""))) continue;
    if (filters["method"] && f["method"] !== filters["method"]) continue;
    if (filters["status"] && !filters["status"].includes(f["status"])) continue;
    if (filters["from_cache"] !== undefined && !!f["from_cache"] !== filters["from_cache"]) continue;
    if (filters["from_service_worker"] !== undefined &&
        !!f["from_service_worker"] !== filters["from_service_worker"]) continue;
    const durMs = f["ts_start_ms"] && f["ts_end_ms"]
      ? Math.round(((f["ts_end_ms"] as number) - (f["ts_start_ms"] as number)) * 1000 * 10) / 10
      : null;
    const row: Rec = {
      flow_id: f["request_key"],
      request_key: f["request_key"],
      method: f["method"],
      url: f["url"],
      status: f["status"],
      req_bytes: f["req_bytes"],
      resp_bytes: f["resp_bytes"],
      body_sha256: null, // CDP 兜底拿不到
      duration_ms: durMs,
      from_cache: f["from_cache"] ?? false,
      from_service_worker: f["from_service_worker"] ?? false,
      origin_call_id: null, // CDP 层恒缺失
      origin_pid: null,
      capture_status: null,
      redirect_hops: f["redirect_hops"] ?? 0,
      initiator: f["initiator"],
      origin: "cdp",
    };
    if ((args["mode"] || "compact") === "full") {
      row["headers"] = f["headers"];
      row["resp_headers"] = f["resp_headers"];
      row["redirect_chain"] = f["redirect_chain"];
      if (f["failed"]) row["error_text"] = f["error_text"];
    }
    out.push(row);
  }
  const page = out.slice(skip, skip + limit);
  const nextCursor = skip + limit < out.length
    ? encodeCursor({ skip: skip + limit, log: "http_flows" })
    : null;
  return makeResult({
    session_id: s.session_id,
    flows: page,
    total: out.length,
    next_cursor: nextCursor,
    truncated: nextCursor !== null,
  });
});

tool(
  "get_request_detail",
  "Full request detail (headers/timing/post body/response body) with separate " +
  "response (`body`) and request (`request_body`) controls ('text'|'base64'|'none'|'save'). " +
  "Always emits explicit truncation & UTF-8 byte counts (`post_text_truncated`, " +
  "`post_returned_bytes`, `post_total_bytes`, `post_sha256`); use `request_body='save'` " +
  "or `body='save'` to export full bodies to disk without inline truncation. Supports fields and max_bytes_per_field.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      backend: { type: "string", enum: ["urlloader", "cdp"] },
      request_key: { type: "string" },
      include_body: { type: "boolean", default: true, description: "legacy toggle for response body (overridden by body param if set)" },
      body: {
        type: "string",
        enum: ["text", "base64", "none", "save"],
        description: "response body mode: single non-duplicated representation or 'save' to disk",
      },
      save_to: { type: "string", description: "output file path when body='save' (optional)" },
      body_max_bytes: { type: "integer", default: 16384, description: "max UTF-8 bytes for inline response body (and default for request_body_max_bytes)" },
      request_body: {
        type: "string",
        enum: ["text", "base64", "none", "save"],
        default: "text",
        description: "request POST body mode independent of response body: 'text' (default, UTF-8 byte-safe), 'base64', 'none', or 'save' full un-truncated bytes to disk",
      },
      request_body_max_bytes: { type: "integer", description: "max UTF-8 bytes for inline request POST body (defaults to body_max_bytes, max 65536)" },
      save_request_to: { type: "string", description: "output file path when request_body='save' (optional)" },
      fields: { type: "array", items: { type: "string" }, description: "project only these fields (dot paths supported)" },
      max_bytes_per_field: { type: "integer", description: "clamp individual field values to N UTF-8 bytes" },
    },
    required: ["request_key"],
  },
)(async function getRequestDetail(this: void, args: Args, mgr?: any): Promise<Rec> {
  const s = sessionOf(args, mgr || getMgr());
  const [source, cli] = directOrCdp(s, args["backend"]);
  const includeBody = args["include_body"] !== undefined ? !!args["include_body"] : true;
  const bodyMode = args["body"] as hp.BodyMode | undefined;
  const saveTo = args["save_to"] as string | undefined;
  const reqBodyMode = args["request_body"] as hp.BodyMode | undefined;
  const reqBodyMaxBytes = args["request_body_max_bytes"] !== undefined
    ? Number(args["request_body_max_bytes"]) : undefined;
  const saveRequestTo = args["save_request_to"] as string | undefined;
  const fields = args["fields"] as string[] | undefined;
  const maxBytesPerField = args["max_bytes_per_field"] as number | undefined;
  if (source === "urlloader") {
    const flows = hp.HttpFlows.load(s.trace_root);
    const rec = flows.find(args["request_key"]);
    if (rec === null) {
      const seen = flows.rows.slice(0, 20).map((r) => r["requestId"]);
      throw new ToolError(
        `unknown request_key '${args["request_key"]}' (seen: ${JSON.stringify(seen)})`);
    }
    const maxInline = Math.min(args["body_max_bytes"] !== undefined ? args["body_max_bytes"] : 16384, 65536);
    const detail = hp.packetDetail(
      s.trace_root,
      rec,
      includeBody,
      maxInline,
      bodyMode,
      saveTo,
      {
        requestBodyMode: reqBodyMode,
        requestBodyMaxBytes: reqBodyMaxBytes,
        saveRequestTo,
      },
    );
    const hasOriginCall = typeof detail["origin_call_id"] === "number" && (detail["origin_call_id"] as number) > 0;
    if ((detail["origin_pid"] as number) > 0) {
      const ctxReg = loadContextRegistry(s.trace_root);
      const resolved = ctxReg.resolveHttpFlowRealm(detail);
      detail["correlation_confidence"] = hasOriginCall ? "kernel_exact" : "inferred";
      detail["realm_kind"] = resolved.realm_kind;
      detail["execution_context_url"] = resolved.execution_context_url;
      detail["execution_realm_id"] = resolved.execution_realm_id;
      detail["execution_context_id"] = resolved.execution_context_id;
      detail["realm_resolution"] = resolved.realm_resolution;
      if (resolved.creator_realm_kind) {
        detail["creator_realm_kind"] = resolved.creator_realm_kind;
        detail["creator_context_url"] = resolved.creator_context_url;
        detail["creator_realm_id"] = resolved.creator_realm_id;
      }
    } else {
      detail["correlation_confidence"] = "none";
      const rk = String(detail["request_kind"] || "");
      detail["correlation_missing_reason"] = rk === "navigation"
        ? "navigation_request"
        : (rk === "browser_or_background" ? "browser_or_background_request" : "no_renderer_origin_call_id");
    }
    const respCt = String(((detail["response"] as Rec)?.["content_type"] || (detail["response"] as Rec)?.["mime_type"] || ""));
    if (detail["response_body"] && detectEncryptedBody(detail["response_body"], respCt)) {
      detail["encrypted_body"] = true;
    }
    const projected = projectObject(detail, fields, maxBytesPerField);
    return makeResult(projected, { traceRoot: s.trace_root, toolName: "get_request_detail" });
  }
  const c = cli!;
  await c.enableNetwork();
  const f = c.getFlow(args["request_key"]);
  if (!f) {
    const seen = c.flowsSnapshot().slice(0, 20).map((x) => x["request_key"]);
    throw new ToolError(
      `unknown request_key '${args["request_key"]}' (seen: ${JSON.stringify(seen)})`);
  }
  const detail: Rec = {
    request_key: f["request_key"],
    origin: "cdp",
    request: {
      url: f["url"],
      method: f["method"],
      headers: f["headers"],
    },
    response: {
      status: f["status"],
      headers: f["resp_headers"],
      mime_type: f["mime_type"],
    },
    timing: { ts_start_ms: f["ts_start_ms"], ts_end_ms: f["ts_end_ms"] },
    redirect_chain: f["redirect_chain"] || [],
    redirect_hops: f["redirect_hops"] ?? 0,
    initiator: f["initiator"],
    from_cache: f["from_cache"] ?? false,
    from_service_worker: f["from_service_worker"] ?? false,
    resp_bytes: f["resp_bytes"],
    origin_call_id: null,
    capture_status: null,
  };
  if (f["failed"]) detail["error_text"] = f["error_text"];
  if (includeBody && f["status"] !== undefined && f["status"] !== null) {
    try {
      const body = await c.getResponseBody(args["request_key"]);
      const text = (body["body"] as string) || "";
      const maxb = Math.min(
        args["body_max_bytes"] !== undefined ? args["body_max_bytes"] : 16384, 16384);
      if (body["base64Encoded"]) {
        detail["response_body"] = {
          kind: "base64",
          bytes: text.length,
          base64: text.slice(0, maxb),
          truncated: text.length > maxb,
        };
      } else {
        detail["response_body"] = {
          kind: "text",
          bytes: Buffer.byteLength(text, "utf8"),
          text: text.slice(0, maxb),
          truncated: text.length > maxb,
        };
      }
    } catch (e) {
      detail["response_body"] = { error: String((e as Error).message) };
    }
  }
  return makeResult(detail);
});

tool(
  "get_websocket_frames",
  "WebSocket frames. MCP-3: direct read of websocket_frames.jsonl " +
  "(ws_frame.v1: dir/opcode/fin/payload_len/payload_b64 with " +
  "MOZ_DOM_WS_MAX_BYTES truncation). CDP webSocketFrameSent/Received " +
  "fallback (no payload) when the direct files are absent.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      backend: { type: "string", enum: ["urlloader", "cdp"] },
      url_contains: { type: "string" },
      direction: { type: "string", enum: ["send", "recv"] },
      opcode: { type: "integer" },
      cursor: { type: "string" },
      limit: { type: "integer", default: 50 },
    },
  },
)(async function getWebsocketFrames(this: void, args: Args, mgr?: any): Promise<Rec> {
  const s = sessionOf(args, mgr || getMgr());
  const [source, cli] = directOrCdp(s, args["backend"]);
  if (source === "urlloader" ||
      (args["backend"] !== "cdp" &&
       fs.existsSync(path.join(s.trace_root, hp.WS_FRAMES)))) {
    let frames = hp.readWsFrames(s.trace_root).map(hp.wsFrameRow);
    if (args["url_contains"]) {
      frames = frames.filter((f) => String(f["url"] || "").includes(args["url_contains"]));
    }
    if (args["direction"]) {
      frames = frames.filter((f) => f["direction"] === args["direction"]);
    }
    if (args["opcode"] !== undefined && args["opcode"] !== null) {
      frames = frames.filter((f) => f["opcode"] === args["opcode"]);
    }
    const limit = clampLimit(args["limit"]);
    const cur = args["cursor"] ? decodeCursor(args["cursor"]) as Rec : {};
    const skip = (cur["skip"] as number) || 0;
    const page = frames.slice(skip, skip + limit);
    const nextCursor = skip + limit < frames.length
      ? encodeCursor({ skip: skip + limit, log: "ws_frames" })
      : null;
    return makeResult({
      session_id: s.session_id, frames: page, total: frames.length,
      next_cursor: nextCursor, origin: "urlloader",
    });
  }
  const c = cli!;
  await c.enableNetwork();
  const frames: Rec[] = [];
  for (const ev of c.eventsSnapshot()) {
    const m = String(ev["method"] || "");
    let direction: string;
    if (m === "Network.webSocketFrameSent") direction = "send";
    else if (m === "Network.webSocketFrameReceived") direction = "recv";
    else continue;
    const p = (ev["params"] || {}) as Rec;
    const fr = (p["response"] || {}) as Rec;
    frames.push({
      direction,
      request_key: p["requestId"],
      url: null,
      opcode: null,
      payload_len: fr["payloadLength"],
      payload: fr["payloadData"],
      origin: "cdp",
    });
  }
  if (args["direction"]) {
    const filtered: Rec[] = [];
    for (const f of frames) {
      if (f["direction"] === args["direction"]) filtered.push(f);
    }
    frames.length = 0;
    frames.push(...filtered);
  }
  const limit = clampLimit(args["limit"]);
  const cur = args["cursor"] ? decodeCursor(args["cursor"]) as Rec : {};
  const skip = (cur["skip"] as number) || 0;
  const page = frames.slice(skip, skip + limit);
  const nextCursor = skip + limit < frames.length
    ? encodeCursor({ skip: skip + limit, log: "ws_frames" })
    : null;
  return makeResult({
    session_id: s.session_id, frames: page, total: frames.length,
    next_cursor: nextCursor,
    note: "CDP fallback: opcode/mask/fin detail and payload_b64 semantics land " +
          "with MCP-3 URLLoader direct read",
  });
});

tool(
  "get_websocket_handshakes",
  "WebSocket handshakes (MCP-3: websocket_handshake.jsonl direct read; " +
  "CDP webSocketCreated/opened events fallback).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      backend: { type: "string", enum: ["urlloader", "cdp"] },
      url_contains: { type: "string" },
    },
  },
)(async function getWebsocketHandshakes(this: void, args: Args, mgr?: any): Promise<Rec> {
  const s = sessionOf(args, mgr || getMgr());
  const [_source, cli] = directOrCdp(s, args["backend"]);
  if (args["backend"] !== "cdp" &&
      fs.existsSync(path.join(s.trace_root, hp.WS_HANDSHAKE))) {
    const hs = hp.readWsHandshakes(s.trace_root);
    const filtered = args["url_contains"]
      ? hs.filter((h) => String(h["url"] || "").includes(args["url_contains"]))
      : hs;
    for (const h of filtered) h["origin"] = "urlloader";
    return makeResult({ session_id: s.session_id, handshakes: filtered });
  }
  const c = cli!;
  await c.enableNetwork();
  const hs: Rec[] = [];
  for (const ev of c.eventsSnapshot()) {
    const m = String(ev["method"] || "");
    if (m !== "Network.webSocketCreated" &&
        m !== "Network.webSocketWillSendHandshakeRequest" &&
        m !== "Network.webSocketHandshakeResponseReceived") {
      continue;
    }
    const p = (ev["params"] || {}) as Rec;
    const rid = p["requestId"];
    let row = hs.find((h) => h["request_key"] === rid);
    if (row === undefined) {
      row = { request_key: rid, url: p["url"], origin: "cdp" };
      hs.push(row);
    }
    if (m === "Network.webSocketWillSendHandshakeRequest") {
      row["request_headers"] = ((p["request"] || {}) as Rec)["headers"];
    } else if (m === "Network.webSocketHandshakeResponseReceived") {
      const resp = (p["response"] || {}) as Rec;
      row["status"] = resp["status"];
      row["response_headers"] = resp["headers"];
    }
  }
  const filtered = args["url_contains"]
    ? hs.filter((h) => String(h["url"] || "").includes(args["url_contains"]))
    : hs;
  return makeResult({ session_id: s.session_id, handshakes: filtered });
});

export const getHttpFlows = TOOLS.get("get_http_flows")!.handler;
export const getRequestDetail = TOOLS.get("get_request_detail")!.handler;
export const getWebsocketFrames = TOOLS.get("get_websocket_frames")!.handler;
export const getWebsocketHandshakes = TOOLS.get("get_websocket_handshakes")!.handler;
