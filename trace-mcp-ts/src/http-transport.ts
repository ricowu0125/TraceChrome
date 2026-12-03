/** Streamable HTTP transport for McpServerCore (2025-03-26 spec, simplified).
 *
 * - POST /mcp : JSON-RPC request -> core.dispatch -> plain JSON response
 * - initialize creates a logical session; its id is returned in the
 *   Mcp-Session-Id response header.
 * - GET /mcp : liveness/health probe.
 * - Security: binds 127.0.0.1 only; CORS restricted to localhost origins.
 */
import * as http from "http";
import * as crypto from "crypto";
import type { McpServerCore, JsonRpcRequest, JsonRpcResponse } from "./server";

export const PROTOCOL_VERSION_HTTP = "2025-03-26";

export interface HttpTransportOptions {
  host?: string;            // default 127.0.0.1
  port?: number;            // default 0 = random free port
  endPoint?: string;        // default "/mcp"
  maxBodyBytes?: number;    // default 8 MiB
  allowedOrigins?: string[];// extra origins allowed by CORS (beyond localhost)
  logger?: (line: string) => void;
}

export interface HttpTransportHandle {
  port: number;
  host: string;
  url: string;              // http://127.0.0.1:<port>/mcp
  server: http.Server;
  close(): Promise<void>;
  sessionCount(): number;
}

function localhostOriginAllowed(origin: string): boolean {
  if (!origin) return true;
  const m = /^https?:\/\/([^/:]+)(?::\d+)?$/i.exec(origin);
  if (!m) return false;
  const h = m[1].toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]";
}

export class McpHttpError extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.name = "McpHttpError";
    this.status = status;
  }
}

/** Start the streamable-HTTP transport around a McpServerCore. */
export function startHttpTransport(
  core: McpServerCore,
  opts: HttpTransportOptions = {},
): Promise<HttpTransportHandle> {
  const host = opts.host || "127.0.0.1";
  const endPoint = opts.endPoint || "/mcp";
  const maxBody = opts.maxBodyBytes || 8 * 1024 * 1024;
  const extraOrigins = new Set((opts.allowedOrigins || []).map((s) => s.toLowerCase()));
  const log = opts.logger || (() => { /* silent */ });
  const sessions = new Set<string>();
  const trackedSockets = new Set<import("net").Socket>();
  const server = http.createServer((req, res) => {
    void handle(core, req, res).catch((e) => {
      const status = e instanceof McpHttpError ? e.status : 500;
      const msg = e instanceof McpHttpError ? e.message : String((e as Error).message || e);
      if (!res.headersSent) {
        res.writeHead(status, { "Content-Type": "application/json" });
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: msg } }));
    });
  });
  server.on("connection", (sock) => {
    trackedSockets.add(sock);
    sock.on("close", () => trackedSockets.delete(sock));
  });

  async function handle(
    _core: McpServerCore,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = (req.url || "/").split("?")[0];

    const origin = String(req.headers.origin || "");
    const originAllowed = localhostOriginAllowed(origin) || extraOrigins.has(origin.toLowerCase());
    const corsHeaders: Record<string, string> = originAllowed && origin
      ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Mcp-Session-Id, MCP-Protocol-Version",
        "Access-Control-Expose-Headers": "Mcp-Session-Id",
        Vary: "Origin",
      }
      : {};

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (url === "/health" || (req.method === "GET" && url === endPoint)) {
      res.writeHead(200, { "Content-Type": "application/json", ...corsHeaders });
      res.end(JSON.stringify({
        ok: true,
        server: core.serverName,
        version: core.version,
        protocol: PROTOCOL_VERSION_HTTP,
        sessions: sessions.size,
      }));
      return;
    }

    if (url !== endPoint) {
      res.writeHead(404, { "Content-Type": "application/json", ...corsHeaders });
      res.end(JSON.stringify({ error: `not found: ${url}` }));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST, GET, OPTIONS", ...corsHeaders });
      res.end(JSON.stringify({ error: `method ${req.method} not allowed on ${endPoint}` }));
      return;
    }

    const contentType = String(req.headers["content-type"] || "");
    if (contentType && !/application\/json/i.test(contentType)) {
      throw new McpHttpError(415, `unsupported content-type: ${contentType}`);
    }
    const accept = String(req.headers.accept || "");
    if (accept && !/application\/json/i.test(accept) && !/text\/event-stream/i.test(accept)) {
      throw new McpHttpError(406, "Accept must include application/json or text/event-stream");
    }

    const body = await readBody(req, maxBody);
    let msg: JsonRpcRequest;
    try {
      const parsed = JSON.parse(body.toString("utf8"));
      if (Array.isArray(parsed)) {
        throw new McpHttpError(400, "batch requests not supported on this face");
      }
      if (parsed === null || typeof parsed !== "object" || typeof parsed.method !== "string") {
        throw new McpHttpError(400, "not a JSON-RPC request (missing method)");
      }
      msg = parsed as JsonRpcRequest;
    } catch (e) {
      if (e instanceof McpHttpError) throw e;
      throw new McpHttpError(400, `invalid JSON body: ${(e as Error).message}`);
    }

    let sessionId = String(req.headers["mcp-session-id"] || "");
    if (msg.method === "initialize") {
      sessionId = crypto.randomUUID();
      sessions.add(sessionId);
      log(`http: initialize -> session ${sessionId.slice(0, 8)}…`);
    } else if (sessionId) {
      if (!sessions.has(sessionId)) {
        if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionId)) {
          // Stateless core: transparently re-adopt valid UUID sessions across daemon restarts
          sessions.add(sessionId);
        } else {
          throw new McpHttpError(404, `unknown Mcp-Session-Id: ${sessionId}`);
        }
      }
    }

    const resp: JsonRpcResponse | null = await core.dispatch(msg, {
      mcpSessionId: sessionId || undefined,
    });
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...corsHeaders,
    };
    if (msg.method === "initialize" && sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
    }
    if (resp === null) {
      res.writeHead(202, headers);
      res.end();
      return;
    }
    res.writeHead(200, headers);
    res.end(JSON.stringify(resp));
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port || 0, host, () => {
      const addr = server.address() as { port: number };
      const port = addr.port;
      resolve({
        port,
        host,
        url: `http://${host}:${port}${endPoint}`,
        server,
        sessionCount: () => sessions.size,
        close: () => new Promise<void>((res2) => {
          for (const sid of sessions) sessions.delete(sid);
          for (const sock of trackedSockets) {
            try { sock.destroy(); } catch { /* already gone */ }
          }
          trackedSockets.clear();
          server.close(() => res2());
          setTimeout(() => res2(), 1500).unref?.();
        }),
      });
      log(`http transport listening on ${host}:${port}${endPoint}`);
    });
  });
}

function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    req.on("data", (c: Buffer) => {
      if (over) return;
      total += c.length;
      if (total > maxBytes) {
        over = true;
        chunks.length = 0;
        reject(new McpHttpError(413, `body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", (e) => reject(e));
  });
}
