/** Server-side batch Debugger logpoint / sampling engine.
 *
 *  Instead of pausing the browser for LLM single-stepping, logpoints run entirely
 *  inside the MCP process: on Debugger.paused, configured expressions (and optional
 *  call stack / local scope) are safely evaluated with strict depth & byte limits,
 *  recorded to memory + <trace_root>/debugger/logpoints.jsonl, and immediately
 *  resumed via Debugger.resume under an unconditional pause watchdog timer.
 */
import * as fs from "fs";
import * as path from "path";
import { CdpClient, Rec, TargetEntry } from "./cdp";

export interface LogpointInput {
  id?: string;
  // Location: either url / url_regex OR exact script_id (for minified single-line / eval JS)
  url?: string;
  url_regex?: string;
  script_id?: string;
  line: number;              // 1-based line number (converted to 0-based CDP lineNumber)
  column?: number;           // 0-based column number (default 0)
  condition?: string;        // optional V8 native breakpoint condition
  expressions?: string[];    // JS expressions evaluated in top call frame on each hit
  capture_scope?: boolean;   // default false: capture bounded local/closure vars
  capture_stack?: boolean;   // default true: capture top call frames
  max_stack_frames?: number; // default 8 (1..32)
  max_hits?: number;         // default 50 (1..1000); auto-removes breakpoint once reached
  max_value_bytes?: number;  // default 2048 (128..32768)
  max_depth?: number;        // default 3 (1..6)
  pause_watchdog_ms?: number;// default 1500 (200..5000)
  target_id?: string;        // optional target_id or "all" (default: main page target)
}

export interface LogpointState {
  id: string;
  url?: string;
  url_regex?: string;
  script_id?: string;
  line: number;
  column: number;
  condition?: string;
  expressions: string[];
  capture_scope: boolean;
  capture_stack: boolean;
  max_stack_frames: number;
  max_hits: number;
  max_value_bytes: number;
  max_depth: number;
  pause_watchdog_ms: number;
  target_id: string; // resolved target_id or "all"
  active: boolean;
  hits: number;
  last_ts: number | null;
  last_error: string | null;
  // sessionId -> CDP breakpointId
  breakpoints: Map<string, string>;
  actual_locations: Array<{ target_id: string; script_id: string; line: number; column: number }>;
}

export interface LogpointSummary {
  id: string;
  url?: string;
  url_regex?: string;
  script_id?: string;
  line: number;
  column: number;
  condition?: string;
  expressions: string[];
  capture_scope: boolean;
  capture_stack: boolean;
  max_hits: number;
  max_value_bytes: number;
  max_depth: number;
  pause_watchdog_ms: number;
  target_id: string;
  active: boolean;
  hits: number;
  last_ts: number | null;
  last_error: string | null;
  actual_locations: Array<{ target_id: string; script_id: string; line: number; column: number }>;
}

export interface ParsedScriptInfo {
  script_id: string;
  target_id: string;
  url: string;
  start_line: number; // 1-based
  end_line: number;   // 1-based
  length: number;
  hash: string;
}

export interface LogpointHit {
  hit_index: number;
  ts: number;
  logpoint_id: string;
  target_id: string | null;
  location: {
    script_id: string;
    url: string;
    line: number;   // 1-based
    column: number; // 0-based
    function_name: string;
  };
  values: Record<string, unknown>;
  scope?: Array<{ type: string; vars: Record<string, unknown> }>;
  stack?: Array<{ function_name: string; script_id: string; url: string; line: number; column: number }>;
}

const MAX_IN_MEMORY_HITS = 2000;
const MAX_SCRIPTS_PER_ENGINE = 5000;

/** Build an in-frame IIFE that evaluates `expr` and converts the result into a
 *  depth-limited, circular-safe, TypedArray-aware, byte-capped JSON preview BEFORE
 *  it crosses the CDP WebSocket. */
export function buildSafeEvalExpression(
  expr: string,
  maxDepth = 3,
  maxValueBytes = 2048,
): string {
  const d = Math.min(Math.max(Math.floor(maxDepth), 1), 6);
  const b = Math.min(Math.max(Math.floor(maxValueBytes), 128), 32768);
  return `(() => {
  const __MAX_D = ${d};
  const __MAX_B = ${b};
  const __seen = new WeakSet();
  const __hex = (u8) => {
    const n = Math.min(u8.length, 64);
    let s = "";
    for (let i = 0; i < n; i++) s += u8[i].toString(16).padStart(2, "0");
    return s + (u8.length > 64 ? "...(+" + (u8.length - 64) + "B)" : "");
  };
  const __ser = (v, dep) => {
    if (v === null) return null;
    const t = typeof v;
    if (t === "undefined") return "[undefined]";
    if (t === "boolean") return v;
    if (t === "number") return Number.isFinite(v) ? v : String(v);
    if (t === "bigint") return v.toString() + "n";
    if (t === "symbol") return String(v);
    if (t === "function") return "[Function " + (v.name || "anonymous") + "]";
    if (t === "string") {
      const __sc = Math.max(32, __MAX_B - 32);
      return v.length > __sc ? v.slice(0, __sc) + "...[+" + (v.length - __sc) + " chars]" : v;
    }
    if (v instanceof ArrayBuffer) {
      return { _type: "ArrayBuffer", byteLength: v.byteLength, hex: __hex(new Uint8Array(v)) };
    }
    if (ArrayBuffer.isView(v)) {
      const u8 = new Uint8Array(v.buffer, v.byteOffset, Math.min(v.byteLength, 64));
      return { _type: v.constructor ? v.constructor.name : "TypedArray", byteLength: v.byteLength, hex: __hex(u8) };
    }
    if (v instanceof Error) {
      return { _type: v.name || "Error", message: String(v.message || "").slice(0, 512) };
    }
    if (__seen.has(v)) return "[Circular]";
    if (dep >= __MAX_D) return "[" + (v.constructor ? v.constructor.name : "Object") + "]";
    __seen.add(v);
    if (Array.isArray(v)) {
      const cap = Math.min(v.length, 32);
      const out = [];
      for (let i = 0; i < cap; i++) {
        try { out.push(__ser(v[i], dep + 1)); } catch { out.push("[Unreadable]"); }
      }
      if (v.length > cap) out.push("...(+" + (v.length - cap) + " items)");
      return out;
    }
    const tag = v.constructor ? v.constructor.name : "Object";
    if (typeof Node !== "undefined" && v instanceof Node) {
      return "[" + tag + (v.nodeName ? " " + v.nodeName : "") + "]";
    }
    let keys;
    try { keys = Object.keys(v); } catch { return "[" + tag + "]"; }
    const out = {};
    const cap = Math.min(keys.length, 32);
    for (let i = 0; i < cap; i++) {
      const k = keys[i];
      try { out[k] = __ser(v[k], dep + 1); } catch (e) { out[k] = "[GetterError]"; }
    }
    if (keys.length > cap) out["__more_keys__"] = keys.length - cap;
    return out;
  };
  try {
    const __val = (${expr});
    const __res = __ser(__val, 0);
    const __json = JSON.stringify(__res);
    if (typeof __json === "string" && __json.length > __MAX_B) {
      return { _truncated: true, preview: __json.slice(0, __MAX_B) + "...[+" + (__json.length - __MAX_B) + " bytes]" };
    }
    return __res;
  } catch (__err) {
    return { _eval_error: String(__err && __err.message ? __err.message : __err) };
  }
})()`;
}

function clampString(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let cut = s.slice(0, maxBytes);
  while (Buffer.byteLength(cut, "utf8") > maxBytes && cut.length > 0) {
    cut = cut.slice(0, Math.floor(cut.length * 0.9));
  }
  return `${cut}…[truncated]`;
}

export class CdpDebuggerEngine {
  private cdp: CdpClient;
  private traceRoot: string;
  private logFilePath: string;
  private logpoints = new Map<string, LogpointState>();
  private lpSeq = 0;
  private hitSeq = 0;
  private hits: LogpointHit[] = [];
  private enabledSessions = new Set<string>();
  // `${sessionId}:${scriptId}` -> ParsedScriptInfo
  private scripts = new Map<string, ParsedScriptInfo>();
  private activeWatchdogs = new Map<string, ReturnType<typeof setTimeout>>();
  private pausedSessions = new Set<string>();
  private watchdogResumes = 0;
  private unsubEvent: () => void;
  private unsubAttach: () => void;
  private unsubDetach: () => void;
  private unsubClose: () => void;

  constructor(cdp: CdpClient, traceRoot: string) {
    this.cdp = cdp;
    this.traceRoot = traceRoot;
    this.logFilePath = path.join(traceRoot, "debugger", "logpoints.jsonl");

    this.unsubEvent = cdp.onCdpEvent((method, params, sessionId) => {
      if (!sessionId) return;
      if (method === "Debugger.scriptParsed") {
        this.onScriptParsed(sessionId, params);
      } else if (method === "Debugger.paused") {
        void this.onDebuggerPaused(sessionId, params);
      } else if (method === "Debugger.resumed") {
        this.clearWatchdog(sessionId);
        this.pausedSessions.delete(sessionId);
      }
    });
    this.unsubAttach = cdp.onTargetAttach(async (entry) => {
      await this.syncSession(entry);
    });
    this.unsubDetach = cdp.onTargetDetach((_entry, sessionId) => {
      this.clearWatchdog(sessionId);
      this.pausedSessions.delete(sessionId);
      this.enabledSessions.delete(sessionId);
      for (const lp of this.logpoints.values()) {
        lp.breakpoints.delete(sessionId);
      }
    });
    this.unsubClose = cdp.onClose(() => {
      this.clearAllWatchdogs();
      this.pausedSessions.clear();
      this.enabledSessions.clear();
    });
  }

  dispose(): void {
    this.clearAllWatchdogs();
    this.unsubEvent();
    this.unsubAttach();
    this.unsubDetach();
    this.unsubClose();
    this.enabledSessions.clear();
  }

  private clearWatchdog(sessionId: string): void {
    const t = this.activeWatchdogs.get(sessionId);
    if (t) {
      clearTimeout(t);
      this.activeWatchdogs.delete(sessionId);
    }
  }

  private clearAllWatchdogs(): void {
    for (const t of this.activeWatchdogs.values()) clearTimeout(t);
    this.activeWatchdogs.clear();
  }

  getLogFilePath(): string {
    return this.logFilePath;
  }

  getWatchdogResumeCount(): number {
    return this.watchdogResumes;
  }

  private onScriptParsed(sessionId: string, params: Rec): void {
    const scriptId = String(params["scriptId"] || "");
    if (!scriptId) return;
    const target = this.cdp.getTargetBySession(sessionId);
    const targetId = target ? target.target_id : sessionId;
    const key = `${sessionId}:${scriptId}`;
    if (this.scripts.size >= MAX_SCRIPTS_PER_ENGINE && !this.scripts.has(key)) {
      const oldest = this.scripts.keys().next().value;
      if (oldest) this.scripts.delete(oldest);
    }
    this.scripts.set(key, {
      script_id: scriptId,
      target_id: targetId,
      url: String(params["url"] || ""),
      start_line: Number(params["startLine"] || 0) + 1,
      end_line: Number(params["endLine"] || 0) + 1,
      length: Number(params["length"] || 0),
      hash: String(params["hash"] || ""),
    });
  }

  async ensureDebuggerEnabled(sessionId: string): Promise<void> {
    if (this.enabledSessions.has(sessionId)) return;
    await this.cdp.sendOnSession(sessionId, "Debugger.enable", { maxScriptsCacheSize: 10000000 }, 5000);
    // Never pause on caught/uncaught exceptions — only explicit logpoints.
    await this.cdp.sendOnSession(sessionId, "Debugger.setPauseOnExceptions", { state: "none" }, 2000).catch(() => {});
    this.enabledSessions.add(sessionId);
  }

  async listScripts(opts?: {
    target_id?: string;
    url_contains?: string;
    limit?: number;
  }): Promise<ParsedScriptInfo[]> {
    await this.cdp.ensureAutoAttach();
    const wantTarget = opts?.target_id;
    if (wantTarget === "all") {
      const targets = this.cdp.getAttachedTargets();
      await Promise.all(
        targets
          .filter((t) => t.session_id)
          .map((t) => this.ensureDebuggerEnabled(t.session_id!).catch(() => {})),
      );
    } else {
      const tid = wantTarget || this.cdp.getMainPageTargetId();
      if (tid) {
        const sess = await this.cdp.ensureTargetSession(tid, 5000);
        await this.ensureDebuggerEnabled(sess);
      }
    }
    // Brief yield so Debugger.scriptParsed burst from Debugger.enable arrives on the socket.
    await new Promise((r) => setTimeout(r, 40));

    const urlSub = opts?.url_contains || "";
    const limit = Math.min(Math.max(Number(opts?.limit ?? 200), 1), 1000);
    const out: ParsedScriptInfo[] = [];
    for (const s of this.scripts.values()) {
      if (wantTarget && wantTarget !== "all" && s.target_id !== wantTarget) continue;
      if (urlSub && !s.url.includes(urlSub)) continue;
      out.push({ ...s });
      if (out.length >= limit) break;
    }
    return out;
  }

  private normalizeLogpoint(raw: LogpointInput, defaultTargetId: string): LogpointState {
    if (!raw.script_id && !raw.url && !raw.url_regex) {
      throw new Error("Logpoint requires one of script_id, url, or url_regex");
    }
    const line = Number(raw.line);
    if (!Number.isFinite(line) || line < 1) {
      throw new Error("Logpoint requires 1-based line >= 1");
    }
    const column = raw.column !== undefined ? Math.max(0, Math.floor(Number(raw.column))) : 0;
    const id = (typeof raw.id === "string" && raw.id.trim().length > 0)
      ? raw.id.trim()
      : `lp_${++this.lpSeq}`;
    return {
      id,
      url: raw.url,
      url_regex: raw.url_regex,
      script_id: raw.script_id,
      line: Math.floor(line),
      column,
      condition: raw.condition,
      expressions: Array.isArray(raw.expressions)
        ? raw.expressions.filter((e) => typeof e === "string" && e.trim().length > 0)
        : [],
      capture_scope: Boolean(raw.capture_scope),
      capture_stack: raw.capture_stack !== false,
      max_stack_frames: Math.min(Math.max(Math.floor(Number(raw.max_stack_frames ?? 8)), 1), 32),
      max_hits: Math.min(Math.max(Math.floor(Number(raw.max_hits ?? 50)), 1), 1000),
      max_value_bytes: Math.min(Math.max(Math.floor(Number(raw.max_value_bytes ?? 2048)), 128), 32768),
      max_depth: Math.min(Math.max(Math.floor(Number(raw.max_depth ?? 3)), 1), 6),
      pause_watchdog_ms: Math.min(Math.max(Math.floor(Number(raw.pause_watchdog_ms ?? 1500)), 200), 5000),
      target_id: raw.target_id || defaultTargetId,
      active: true,
      hits: 0,
      last_ts: null,
      last_error: null,
      breakpoints: new Map<string, string>(),
      actual_locations: [],
    };
  }

  private summarize(lp: LogpointState): LogpointSummary {
    return {
      id: lp.id,
      ...(lp.url ? { url: lp.url } : {}),
      ...(lp.url_regex ? { url_regex: lp.url_regex } : {}),
      ...(lp.script_id ? { script_id: lp.script_id } : {}),
      line: lp.line,
      column: lp.column,
      ...(lp.condition ? { condition: lp.condition } : {}),
      expressions: [...lp.expressions],
      capture_scope: lp.capture_scope,
      capture_stack: lp.capture_stack,
      max_hits: lp.max_hits,
      max_value_bytes: lp.max_value_bytes,
      max_depth: lp.max_depth,
      pause_watchdog_ms: lp.pause_watchdog_ms,
      target_id: lp.target_id,
      active: lp.active,
      hits: lp.hits,
      last_ts: lp.last_ts,
      last_error: lp.last_error,
      actual_locations: [...lp.actual_locations],
    };
  }

  private async installOnSession(lp: LogpointState, entry: TargetEntry): Promise<void> {
    if (!lp.active || !entry.alive || !entry.session_id) return;
    if (lp.target_id !== "all" && lp.target_id !== entry.target_id) return;
    const sessionId = entry.session_id;
    if (lp.breakpoints.has(sessionId)) return;

    await this.ensureDebuggerEnabled(sessionId);
    const lineNumber = Math.max(0, lp.line - 1);
    const columnNumber = Math.max(0, lp.column);

    try {
      let res: Rec;
      if (lp.script_id) {
        const location: Rec = { scriptId: lp.script_id, lineNumber, columnNumber };
        const params: Rec = { location };
        if (lp.condition) params["condition"] = lp.condition;
        res = await this.cdp.sendOnSession(sessionId, "Debugger.setBreakpoint", params, 5000);
        const bpId = String(res["breakpointId"] || "");
        if (bpId) lp.breakpoints.set(sessionId, bpId);
        const loc = (res["actualLocation"] || {}) as Rec;
        if (loc["scriptId"]) {
          lp.actual_locations.push({
            target_id: entry.target_id,
            script_id: String(loc["scriptId"]),
            line: Number(loc["lineNumber"] || 0) + 1,
            column: Number(loc["columnNumber"] || 0),
          });
        }
      } else {
        const params: Rec = { lineNumber, columnNumber };
        if (lp.url) params["url"] = lp.url;
        else if (lp.url_regex) params["urlRegex"] = lp.url_regex;
        if (lp.condition) params["condition"] = lp.condition;
        res = await this.cdp.sendOnSession(sessionId, "Debugger.setBreakpointByUrl", params, 5000);
        const bpId = String(res["breakpointId"] || "");
        if (bpId) lp.breakpoints.set(sessionId, bpId);
        const locs = (res["locations"] || []) as Rec[];
        for (const loc of locs) {
          lp.actual_locations.push({
            target_id: entry.target_id,
            script_id: String(loc["scriptId"] || ""),
            line: Number(loc["lineNumber"] || 0) + 1,
            column: Number(loc["columnNumber"] || 0),
          });
        }
      }
      lp.last_error = null;
    } catch (e) {
      lp.last_error = (e as Error).message;
    }
  }

  private async removeLogpointBreakpoints(lp: LogpointState): Promise<void> {
    lp.active = false;
    const entries = [...lp.breakpoints.entries()];
    lp.breakpoints.clear();
    await Promise.all(
      entries.map(([sessionId, breakpointId]) =>
        this.cdp.sendOnSession(sessionId, "Debugger.removeBreakpoint", { breakpointId }, 2000).catch(() => {}),
      ),
    );
  }

  private async syncSession(entry: TargetEntry): Promise<void> {
    if (!entry.alive || !entry.session_id) return;
    for (const lp of this.logpoints.values()) {
      if (lp.active && (lp.target_id === "all" || lp.target_id === entry.target_id)) {
        await this.installOnSession(lp, entry);
      }
    }
  }

  private async updateAutoAttachHold(): Promise<void> {
    let anyAll = false;
    for (const lp of this.logpoints.values()) {
      if (lp.active && lp.target_id === "all") {
        anyAll = true;
        break;
      }
    }
    await this.cdp.setWaitForDebuggerHold("debugger", anyAll);
  }

  async setLogpoints(inputs: LogpointInput[]): Promise<LogpointSummary[]> {
    await this.clear();
    return await this.addLogpoints(inputs);
  }

  async addLogpoints(inputs: LogpointInput[]): Promise<LogpointSummary[]> {
    await this.cdp.ensureAutoAttach();
    const defaultTarget = this.cdp.getMainPageTargetId() || "all";

    for (const raw of inputs) {
      const lp = this.normalizeLogpoint(raw, defaultTarget);
      const prev = this.logpoints.get(lp.id);
      if (prev) await this.removeLogpointBreakpoints(prev);
      this.logpoints.set(lp.id, lp);

      if (lp.target_id === "all") {
        const targets = this.cdp.getAttachedTargets();
        for (const t of targets) {
          await this.installOnSession(lp, t);
        }
      } else {
        await this.cdp.ensureTargetSession(lp.target_id, 5000);
        const entry = this.cdp.getTarget(lp.target_id);
        if (entry) await this.installOnSession(lp, entry);
      }
    }
    await this.updateAutoAttachHold();
    return this.getLogpoints();
  }

  async removeLogpoints(ids: string[]): Promise<LogpointSummary[]> {
    for (const id of ids) {
      const lp = this.logpoints.get(id);
      if (lp) {
        await this.removeLogpointBreakpoints(lp);
        this.logpoints.delete(id);
      }
    }
    await this.updateAutoAttachHold();
    if (this.logpoints.size === 0) {
      await this.disableAllSessions();
    }
    return this.getLogpoints();
  }

  async clear(): Promise<void> {
    const all = [...this.logpoints.values()];
    this.logpoints.clear();
    await Promise.all(all.map((lp) => this.removeLogpointBreakpoints(lp)));
    await this.updateAutoAttachHold();
    await this.disableAllSessions();
  }

  private async disableAllSessions(): Promise<void> {
    this.clearAllWatchdogs();
    const sessions = [...this.enabledSessions];
    this.enabledSessions.clear();
    await Promise.all(
      sessions.map(async (sessionId) => {
        if (this.pausedSessions.has(sessionId)) {
          await this.cdp.sendOnSession(sessionId, "Debugger.resume", {}, 1500).catch(() => {});
          this.pausedSessions.delete(sessionId);
        }
        await this.cdp.sendOnSession(sessionId, "Debugger.disable", {}, 2000).catch(() => {});
      }),
    );
  }

  getLogpoints(): LogpointSummary[] {
    return [...this.logpoints.values()].map((lp) => this.summarize(lp));
  }

  readHits(opts?: {
    logpoint_id?: string;
    target_id?: string;
    offset?: number;
    limit?: number;
  }): { total: number; returned: number; hits: LogpointHit[]; log_file: string; watchdog_resumes: number } {
    const lpFilter = opts?.logpoint_id;
    const tidFilter = opts?.target_id;
    const filtered = this.hits.filter((h) => {
      if (lpFilter && h.logpoint_id !== lpFilter) return false;
      if (tidFilter && h.target_id !== tidFilter) return false;
      return true;
    });
    const offset = Math.max(0, Math.floor(Number(opts?.offset ?? 0)));
    const limit = Math.min(Math.max(Math.floor(Number(opts?.limit ?? 100)), 1), 500);
    const slice = filtered.slice(offset, offset + limit);
    return {
      total: filtered.length,
      returned: slice.length,
      hits: slice,
      log_file: this.logFilePath,
      watchdog_resumes: this.watchdogResumes,
    };
  }

  private persistHit(hit: LogpointHit): void {
    try {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
      fs.appendFileSync(this.logFilePath, JSON.stringify(hit) + "\n", "utf8");
    } catch {
      /* disk spill best-effort */
    }
  }

  private async onDebuggerPaused(sessionId: string, params: Rec): Promise<void> {
    this.pausedSessions.add(sessionId);
    const hitBps = new Set<string>(
      Array.isArray(params["hitBreakpoints"]) ? (params["hitBreakpoints"] as string[]) : [],
    );

    const matched: LogpointState[] = [];
    for (const lp of this.logpoints.values()) {
      const bpId = lp.breakpoints.get(sessionId);
      if (bpId && hitBps.has(bpId) && lp.active && lp.hits < lp.max_hits) {
        matched.push(lp);
      }
    }

    if (matched.length === 0) {
      await this.cdp.sendOnSession(sessionId, "Debugger.resume", {}, 2000).catch(() => {});
      this.pausedSessions.delete(sessionId);
      return;
    }

    const watchdogMs = Math.max(...matched.map((lp) => lp.pause_watchdog_ms));
    let watchdogFired = false;
    this.clearWatchdog(sessionId);
    const wd = setTimeout(() => {
      watchdogFired = true;
      this.watchdogResumes++;
      this.activeWatchdogs.delete(sessionId);
      void this.cdp.sendOnSession(sessionId, "Debugger.resume", {}, 2000).catch(() => {});
    }, watchdogMs);
    wd.unref?.();
    this.activeWatchdogs.set(sessionId, wd);

    const toRetire: LogpointState[] = [];
    try {
      const callFrames = Array.isArray(params["callFrames"]) ? (params["callFrames"] as Rec[]) : [];
      const top = callFrames[0] || {};
      const callFrameId = String(top["callFrameId"] || "");
      const topLoc = (top["location"] || {}) as Rec;
      const topScriptId = String(topLoc["scriptId"] || "");
      const topScriptInfo = this.scripts.get(`${sessionId}:${topScriptId}`);
      const target = this.cdp.getTargetBySession(sessionId);
      const targetId = target ? target.target_id : null;
      const now = Date.now();

      for (const lp of matched) {
        if (watchdogFired) break;
        const values: Record<string, unknown> = {};
        for (const expr of lp.expressions) {
          if (watchdogFired) break;
          try {
            const safeExpr = buildSafeEvalExpression(expr, lp.max_depth, lp.max_value_bytes);
            const evalRes = await this.cdp.sendOnSession(sessionId, "Debugger.evaluateOnCallFrame", {
              callFrameId,
              expression: safeExpr,
              returnByValue: true,
              generatePreview: false,
              throwOnSideEffect: false,
              timeout: Math.min(500, watchdogMs),
            }, Math.min(1000, watchdogMs));
            if (evalRes["exceptionDetails"]) {
              values[expr] = {
                _eval_error: clampString(JSON.stringify(evalRes["exceptionDetails"]), 512),
              };
            } else {
              const r = (evalRes["result"] || {}) as Rec;
              values[expr] = "value" in r ? r["value"] : (r["description"] ?? r["type"] ?? null);
            }
          } catch (e) {
            values[expr] = { _eval_error: clampString((e as Error).message, 256) };
          }
        }

        let scopeOut: Array<{ type: string; vars: Record<string, unknown> }> | undefined;
        if (lp.capture_scope && !watchdogFired) {
          scopeOut = await this.captureTopScope(sessionId, top, lp.max_value_bytes, watchdogMs);
        }

        let stackOut: LogpointHit["stack"];
        if (lp.capture_stack) {
          stackOut = callFrames.slice(0, lp.max_stack_frames).map((f) => {
            const loc = (f["location"] || {}) as Rec;
            const sid = String(loc["scriptId"] || "");
            const sinfo = this.scripts.get(`${sessionId}:${sid}`);
            return {
              function_name: String(f["functionName"] || "(anonymous)"),
              script_id: sid,
              url: String(f["url"] || sinfo?.url || ""),
              line: Number(loc["lineNumber"] || 0) + 1,
              column: Number(loc["columnNumber"] || 0),
            };
          });
        }

        const hit: LogpointHit = {
          hit_index: ++this.hitSeq,
          ts: now,
          logpoint_id: lp.id,
          target_id: targetId,
          location: {
            script_id: topScriptId,
            url: String(top["url"] || topScriptInfo?.url || ""),
            line: Number(topLoc["lineNumber"] || 0) + 1,
            column: Number(topLoc["columnNumber"] || 0),
            function_name: String(top["functionName"] || "(anonymous)"),
          },
          values,
          ...(scopeOut ? { scope: scopeOut } : {}),
          ...(stackOut ? { stack: stackOut } : {}),
        };

        this.hits.push(hit);
        if (this.hits.length > MAX_IN_MEMORY_HITS) {
          this.hits.splice(0, this.hits.length - MAX_IN_MEMORY_HITS);
        }
        this.persistHit(hit);

        lp.hits++;
        lp.last_ts = now;
        if (lp.hits >= lp.max_hits) {
          toRetire.push(lp);
        }
      }
    } finally {
      this.clearWatchdog(sessionId);
      if (!watchdogFired) {
        await this.cdp.sendOnSession(sessionId, "Debugger.resume", {}, 2000).catch(() => {});
      }
      this.pausedSessions.delete(sessionId);
      if (toRetire.length > 0) {
        await Promise.all(toRetire.map((lp) => this.removeLogpointBreakpoints(lp)));
        await this.updateAutoAttachHold().catch(() => {});
      }
    }
  }

  private async captureTopScope(
    sessionId: string,
    topFrame: Rec,
    maxValueBytes: number,
    watchdogMs: number,
  ): Promise<Array<{ type: string; vars: Record<string, unknown> }>> {
    const chain = Array.isArray(topFrame["scopeChain"]) ? (topFrame["scopeChain"] as Rec[]) : [];
    const out: Array<{ type: string; vars: Record<string, unknown> }> = [];
    for (const sc of chain) {
      const stype = String(sc["type"] || "");
      if (stype === "global") continue;
      if (out.length >= 3) break;
      const obj = (sc["object"] || {}) as Rec;
      const objectId = typeof obj["objectId"] === "string" ? (obj["objectId"] as string) : "";
      if (!objectId) continue;
      try {
        const propsRes = await this.cdp.sendOnSession(sessionId, "Runtime.getProperties", {
          objectId,
          ownProperties: true,
          accessorPropertiesOnly: false,
          generatePreview: false,
        }, Math.min(500, watchdogMs));
        const props = Array.isArray(propsRes["result"]) ? (propsRes["result"] as Rec[]) : [];
        const vars: Record<string, unknown> = {};
        let count = 0;
        let usedBytes = 0;
        for (const p of props) {
          if (count >= 20 || usedBytes >= maxValueBytes) break;
          const name = String(p["name"] || "");
          if (!name || name === "this") continue;
          const val = (p["value"] || {}) as Rec;
          let repr: unknown;
          if ("value" in val) {
            repr = typeof val["value"] === "string"
              ? clampString(val["value"], Math.min(512, maxValueBytes))
              : val["value"];
          } else {
            repr = val["description"] ?? `[${val["className"] || val["type"] || "object"}]`;
          }
          const sz = Buffer.byteLength(JSON.stringify(repr) || "", "utf8");
          usedBytes += sz;
          vars[name] = repr;
          count++;
        }
        out.push({ type: stype, vars });
      } catch {
        /* ignore unreadable scope */
      }
    }
    return out;
  }
}
