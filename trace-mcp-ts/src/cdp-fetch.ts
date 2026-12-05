/** Declarative CDP Fetch interception / mock / replay engine.
 *
 *  All Fetch.requestPaused events are resolved in-process in sub-millisecond time
 *  (zero LLM round-trips per request). When fulfilling with uncompressed local files
 *  or inline text, stale Content-Encoding / Transfer-Encoding / Content-Length headers
 *  are automatically normalized so Chromium decodes responses cleanly.
 */
import * as fs from "fs";
import * as path from "path";
import { CdpClient, Rec, TargetEntry } from "./cdp";

export type FetchRuleAction = "fulfill" | "modify_request" | "fail" | "passthrough";

export interface FetchRuleInput {
  id?: string;
  url_pattern: string;
  resource_type?: string;
  method?: string;
  target_id?: string;
  action: FetchRuleAction;
  // fulfill options
  status?: number;
  status_text?: string;
  headers?: Record<string, string> | Array<{ name: string; value: string }>;
  body?: string;
  body_base64?: string;
  file_path?: string;
  preserve_encoding?: boolean;
  // modify_request options
  override_url?: string;
  override_method?: string;
  override_headers?: Record<string, string>;
  override_post_data?: string;
  // fail options
  error_reason?: string;
}

export interface FetchRuleState extends FetchRuleInput {
  id: string;
  hits: number;
  last_url: string | null;
  last_ts: number | null;
  last_error: string | null;
}

export interface FetchHitRecord {
  ts: number;
  rule_id: string | null;
  action: string;
  method: string;
  url: string;
  resource_type: string;
  target_id: string | null;
  status?: number;
  bytes?: number;
  error?: string;
}

const MAX_RECENT_HITS = 100;

const EXT_CONTENT_TYPE: Record<string, string> = {
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

const STRIP_ALWAYS = new Set([
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-connection",
  "upgrade",
]);

/** Match URL against rule pattern:
 *  - `regex:<expr>`: RegExp match
 *  - pattern containing `*` or `?`: glob match
 *  - plain string: substring match
 */
export function matchUrlPattern(pattern: string, url: string): boolean {
  if (!pattern || pattern === "*") return true;
  if (pattern.startsWith("regex:")) {
    try {
      return new RegExp(pattern.slice(6)).test(url);
    } catch {
      return false;
    }
  }
  if (!pattern.includes("*") && !pattern.includes("?")) {
    return url.includes(pattern);
  }
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(url);
}

/** Convert rule pattern to CDP Fetch.RequestPattern.urlPattern. */
export function toCdpUrlPattern(pattern: string): string {
  if (!pattern || pattern === "*" || pattern.startsWith("regex:")) return "*";
  if (pattern.includes("*") || pattern.includes("?")) return pattern;
  return `*${pattern}*`;
}

/** Normalize response headers for Fetch.fulfillRequest:
 *  - Strips HTTP/2 pseudo-headers (`:status`, etc.) and hop-by-hop headers.
 *  - When `!preserveEncoding` (default for local file / inline text replay):
 *    removes stale `Content-Encoding` (gzip/br/deflate/zstd) and sets exact `Content-Length`.
 *  - Infers `Content-Type` from `filePath` extension if none is provided.
 */
export function normalizeFulfillHeaders(
  rawHeaders: Record<string, string> | Array<{ name: string; value: string }> | undefined,
  bodyLength: number,
  options?: { preserveEncoding?: boolean; filePath?: string },
): Array<{ name: string; value: string }> {
  const preserveEncoding = Boolean(options?.preserveEncoding);
  const pairs: Array<{ name: string; value: string }> = [];
  if (Array.isArray(rawHeaders)) {
    for (const h of rawHeaders) {
      if (h && typeof h.name === "string") {
        pairs.push({ name: h.name, value: String(h.value ?? "") });
      }
    }
  } else if (rawHeaders && typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders)) {
      pairs.push({ name: k, value: String(v ?? "") });
    }
  }

  const out: Array<{ name: string; value: string }> = [];
  let hasContentType = false;
  let hasContentLength = false;

  for (const h of pairs) {
    const lower = h.name.trim().toLowerCase();
    if (!lower || lower.startsWith(":")) continue;
    if (STRIP_ALWAYS.has(lower)) continue;
    if (!preserveEncoding && (lower === "content-encoding" || lower === "content-length")) {
      continue;
    }
    if (lower === "content-type") hasContentType = true;
    if (lower === "content-length") hasContentLength = true;
    out.push({ name: h.name.trim(), value: h.value });
  }

  if (!hasContentType && options?.filePath) {
    const ext = path.extname(options.filePath).toLowerCase();
    if (EXT_CONTENT_TYPE[ext]) {
      out.push({ name: "Content-Type", value: EXT_CONTENT_TYPE[ext] });
    }
  }
  if (!preserveEncoding || !hasContentLength) {
    out.push({ name: "Content-Length", value: String(bodyLength) });
  }
  return out;
}

export class CdpFetchEngine {
  private cdp: CdpClient;
  private rules: FetchRuleState[] = [];
  private ruleSeq = 0;
  private enabledSessions = new Set<string>();
  private recentHits: FetchHitRecord[] = [];
  private unsubEvent: () => void;
  private unsubAttach: () => void;
  private unsubDetach: () => void;

  constructor(cdp: CdpClient) {
    this.cdp = cdp;
    this.unsubEvent = cdp.onCdpEvent((method, params, sessionId) => {
      if (method === "Fetch.requestPaused" && sessionId) {
        void this.onRequestPaused(sessionId, params);
      }
    });
    this.unsubAttach = cdp.onTargetAttach(async (entry) => {
      await this.syncSession(entry);
    });
    this.unsubDetach = cdp.onTargetDetach((_entry, sessionId) => {
      this.enabledSessions.delete(sessionId);
    });
  }

  dispose(): void {
    this.unsubEvent();
    this.unsubAttach();
    this.unsubDetach();
    this.enabledSessions.clear();
  }

  private normalizeRule(r: FetchRuleInput): FetchRuleState {
    if (!r || typeof r.url_pattern !== "string" || r.url_pattern.trim().length === 0) {
      throw new Error("Fetch rule requires non-empty url_pattern");
    }
    const action = r.action;
    if (!["fulfill", "modify_request", "fail", "passthrough"].includes(action)) {
      throw new Error(`Invalid Fetch rule action '${action}'`);
    }
    if (action === "fulfill" && r.file_path) {
      if (!fs.existsSync(r.file_path) || !fs.statSync(r.file_path).isFile()) {
        throw new Error(`Fetch fulfill file_path not found: ${r.file_path}`);
      }
    }
    const id = (typeof r.id === "string" && r.id.trim().length > 0)
      ? r.id.trim()
      : `fetch_${++this.ruleSeq}`;
    return {
      ...r,
      id,
      url_pattern: r.url_pattern.trim(),
      hits: 0,
      last_url: null,
      last_ts: null,
      last_error: null,
    };
  }

  async setRules(inputs: FetchRuleInput[]): Promise<FetchRuleState[]> {
    const next = inputs.map((r) => this.normalizeRule(r));
    this.rules = next;
    await this.syncAllTargets();
    return this.getRules();
  }

  async addRules(inputs: FetchRuleInput[]): Promise<FetchRuleState[]> {
    for (const raw of inputs) {
      const rule = this.normalizeRule(raw);
      const idx = this.rules.findIndex((x) => x.id === rule.id);
      if (idx >= 0) this.rules[idx] = rule;
      else this.rules.push(rule);
    }
    await this.syncAllTargets();
    return this.getRules();
  }

  async removeRules(ids: string[]): Promise<FetchRuleState[]> {
    const drop = new Set(ids);
    this.rules = this.rules.filter((r) => !drop.has(r.id));
    await this.syncAllTargets();
    return this.getRules();
  }

  async clear(): Promise<void> {
    this.rules = [];
    await this.syncAllTargets();
  }

  getRules(): FetchRuleState[] {
    return this.rules.map((r) => ({ ...r }));
  }

  getRecentHits(limit = 50): FetchHitRecord[] {
    const n = Math.max(0, Math.min(limit, MAX_RECENT_HITS));
    return this.recentHits.slice(-n).map((h) => ({ ...h }));
  }

  getEnabledSessionCount(): number {
    return this.enabledSessions.size;
  }

  private patternsForTarget(targetId: string): Rec[] {
    const matched = this.rules.filter((r) => !r.target_id || r.target_id === targetId);
    if (matched.length === 0) return [];
    const seen = new Set<string>();
    const patterns: Rec[] = [];
    for (const r of matched) {
      const pat: Rec = {
        urlPattern: toCdpUrlPattern(r.url_pattern),
        requestStage: "Request",
      };
      if (r.resource_type) pat["resourceType"] = r.resource_type;
      const key = JSON.stringify(pat);
      if (!seen.has(key)) {
        seen.add(key);
        patterns.push(pat);
      }
    }
    return patterns;
  }

  private async syncSession(entry: TargetEntry): Promise<void> {
    if (!entry.alive || !entry.session_id) return;
    const patterns = this.patternsForTarget(entry.target_id);
    if (patterns.length === 0) {
      if (this.enabledSessions.has(entry.session_id)) {
        this.enabledSessions.delete(entry.session_id);
        await this.cdp.sendOnSession(entry.session_id, "Fetch.disable", {}, 2000).catch(() => {});
      }
      return;
    }
    try {
      await this.cdp.sendOnSession(entry.session_id, "Fetch.enable", { patterns }, 3000);
      this.enabledSessions.add(entry.session_id);
    } catch {
      /* some auxiliary targets do not support Fetch domain */
    }
  }

  private async syncAllTargets(): Promise<void> {
    await this.cdp.ensureAutoAttach();
    const hasGlobalRules = this.rules.some((r) => !r.target_id);
    await this.cdp.setWaitForDebuggerHold("fetch", hasGlobalRules);

    // Ensure any explicitly targeted target_id is attached
    for (const r of this.rules) {
      if (r.target_id) {
        await this.cdp.ensureTargetSession(r.target_id, 5000).catch(() => {});
      }
    }

    const targets = this.cdp.getAttachedTargets();
    await Promise.all(targets.map((t) => this.syncSession(t)));
  }

  private recordHit(rec: FetchHitRecord): void {
    this.recentHits.push(rec);
    if (this.recentHits.length > MAX_RECENT_HITS) {
      this.recentHits.splice(0, this.recentHits.length - MAX_RECENT_HITS);
    }
  }

  private async onRequestPaused(sessionId: string, params: Rec): Promise<void> {
    const requestId = String(params["requestId"] || "");
    if (!requestId) return;
    const req = (params["request"] || {}) as Rec;
    const url = String(req["url"] || "");
    const method = String(req["method"] || "GET");
    const resourceType = String(params["resourceType"] || "Other");
    const target = this.cdp.getTargetBySession(sessionId);
    const targetId = target ? target.target_id : null;

    const rule = this.rules.find((r) => {
      if (r.target_id && targetId && r.target_id !== targetId) return false;
      if (r.method && r.method.toUpperCase() !== method.toUpperCase()) return false;
      if (r.resource_type && r.resource_type.toLowerCase() !== resourceType.toLowerCase()) return false;
      return matchUrlPattern(r.url_pattern, url);
    });

    if (!rule || rule.action === "passthrough") {
      if (rule) {
        rule.hits++;
        rule.last_url = url;
        rule.last_ts = Date.now();
      }
      await this.cdp.sendOnSession(sessionId, "Fetch.continueRequest", { requestId }, 3000).catch(() => {});
      return;
    }

    const now = Date.now();
    try {
      if (rule.action === "fulfill") {
        let bodyBuf: Buffer;
        if (rule.file_path) {
          bodyBuf = fs.readFileSync(rule.file_path);
        } else if (typeof rule.body_base64 === "string") {
          bodyBuf = Buffer.from(rule.body_base64, "base64");
        } else {
          bodyBuf = Buffer.from(String(rule.body ?? ""), "utf8");
        }
        const responseCode = typeof rule.status === "number" ? rule.status : 200;
        const responseHeaders = normalizeFulfillHeaders(rule.headers, bodyBuf.length, {
          preserveEncoding: rule.preserve_encoding,
          filePath: rule.file_path,
        });
        const fulfillParams: Rec = {
          requestId,
          responseCode,
          responseHeaders,
          body: bodyBuf.toString("base64"),
        };
        if (rule.status_text) fulfillParams["responsePhrase"] = rule.status_text;

        await this.cdp.sendOnSession(sessionId, "Fetch.fulfillRequest", fulfillParams, 5000);
        rule.hits++;
        rule.last_url = url;
        rule.last_ts = now;
        rule.last_error = null;
        this.recordHit({
          ts: now, rule_id: rule.id, action: "fulfill", method, url,
          resource_type: resourceType, target_id: targetId,
          status: responseCode, bytes: bodyBuf.length,
        });
        return;
      }

      if (rule.action === "modify_request") {
        const cont: Rec = { requestId };
        if (rule.override_url) cont["url"] = rule.override_url;
        if (rule.override_method) cont["method"] = rule.override_method;
        if (rule.override_headers) {
          const origHeaders = (req["headers"] || {}) as Record<string, string>;
          const merged = new Map<string, { name: string; value: string }>();
          for (const [k, v] of Object.entries(origHeaders)) {
            merged.set(k.toLowerCase(), { name: k, value: String(v) });
          }
          for (const [k, v] of Object.entries(rule.override_headers)) {
            merged.set(k.toLowerCase(), { name: k, value: String(v) });
          }
          cont["headers"] = [...merged.values()];
        }
        if (typeof rule.override_post_data === "string") {
          cont["postData"] = Buffer.from(rule.override_post_data, "utf8").toString("base64");
        }
        await this.cdp.sendOnSession(sessionId, "Fetch.continueRequest", cont, 5000);
        rule.hits++;
        rule.last_url = url;
        rule.last_ts = now;
        rule.last_error = null;
        this.recordHit({
          ts: now, rule_id: rule.id, action: "modify_request", method, url,
          resource_type: resourceType, target_id: targetId,
        });
        return;
      }

      if (rule.action === "fail") {
        await this.cdp.sendOnSession(sessionId, "Fetch.failRequest", {
          requestId,
          errorReason: rule.error_reason || "BlockedByClient",
        }, 5000);
        rule.hits++;
        rule.last_url = url;
        rule.last_ts = now;
        rule.last_error = null;
        this.recordHit({
          ts: now, rule_id: rule.id, action: "fail", method, url,
          resource_type: resourceType, target_id: targetId,
        });
        return;
      }
    } catch (e) {
      const msg = (e as Error).message;
      rule.last_error = msg;
      this.recordHit({
        ts: now, rule_id: rule.id, action: `${rule.action}_error_passthrough`,
        method, url, resource_type: resourceType, target_id: targetId, error: msg,
      });
      // Always continue the request on handler error so the page never deadlocks.
      await this.cdp.sendOnSession(sessionId, "Fetch.continueRequest", { requestId }, 3000).catch(() => {});
    }
  }
}
