/** CDP WebSocket client (v0.8.2):
 *  - Event-driven Promise map (sub-millisecond round-trip; zero 5ms polling).
 *  - Multi-target auto-attach registry (Target.setAutoAttach + Target.setDiscoverTargets)
 *    tracking pages, cross-origin iframes, DedicatedWorkers, SharedWorkers, ServiceWorkers.
 *  - Guaranteed Runtime.runIfWaitingForDebugger in try/finally with bounded timeout
 *    whenever waitForDebuggerOnStart is enabled so child iframes/workers never hang.
 *  - Clean attach/detach/event/close hooks for CdpFetchEngine and CdpDebuggerEngine.
 *  - Minimal detectability by default: Runtime.enable / Network.enable / Debugger.enable /
 *    Fetch.enable are NEVER called unless explicitly requested.
 */
import WebSocketLib from "ws";
const WebSocket = WebSocketLib as unknown as typeof WebSocketLib & {
  new (url: string, opts?: Record<string, unknown>): WebSocketLib;
};
import type { RawData } from "ws";
import { EventEmitter } from "events";

export const EVAL_TIMEOUT_MS = 10000;
const ATTACH_HOOK_TIMEOUT_MS = 2000;

export class CdpError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "CdpError";
  }
}

export type Rec = Record<string, unknown>;

export interface TargetEntry {
  target_id: string;
  session_id: string | null;
  type: string;
  url: string;
  title: string;
  parent_id: string | null;
  alive: boolean;
  attached_at: number | null;
  detached_at?: number;
}

export type CdpEventHandler = (method: string, params: Rec, sessionId?: string) => void;
export type TargetAttachHook = (entry: TargetEntry, waitingForDebugger: boolean) => Promise<void> | void;
export type TargetDetachHook = (entry: TargetEntry, sessionId: string) => void;
export type CdpCloseHook = () => void;

interface PendingCall {
  method: string;
  resolve: (res: Rec) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class CdpClient extends EventEmitter {
  wsUrl: string;
  private ws: WebSocketLib;
  private _id = 0;
  private pending = new Map<number, PendingCall>();
  private openWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  private events: Rec[] = []; // Network.* / Page.loadEventFired 事件缓冲
  private networkEnabled = false;
  private flows = new Map<string, Rec>(); // requestId → flow 拼装
  private pageSession: string | null = null;
  private pageTargetId: string | null = null;
  private closed = false;
  private connFailure: Error | null = null;
  private lastEvCount = -1;

  // Multi-target registry
  private targetsById = new Map<string, TargetEntry>();
  private sessionToTargetId = new Map<string, string>();
  private initializedSessions = new Set<string>();
  private pageEnabledSessions = new Set<string>();
  private discoverEnabled = false;
  private waitForDebuggerHolds = new Set<string>();
  private eventHandlers = new Set<CdpEventHandler>();
  private attachHooks = new Set<TargetAttachHook>();
  private detachHooks = new Set<TargetDetachHook>();
  private closeHooks = new Set<CdpCloseHook>();

  constructor(wsUrl: string) {
    super();
    this.wsUrl = wsUrl;
    this.ws = new WebSocket(wsUrl, {
      // DevTools ws rejects Origin header (403); ws omits Origin by default.
      perMessageDeflate: false,
      handshakeTimeout: 10000,
    });
    this.ws.on("open", () => {
      const waiters = this.openWaiters.splice(0);
      for (const w of waiters) w.resolve();
    });
    this.ws.on("message", (data: RawData) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg === null || typeof msg !== "object") return;
        this.dispatch(msg as Rec);
      } catch {
        /* ignore malformed frame */
      }
    });
    this.ws.on("error", (e: Error) => {
      this.connFailure = e;
      this.closed = true;
      this.rejectAll(new CdpError(`CDP connection error: ${e.message}`));
    });
    this.ws.on("close", () => {
      this.closed = true;
      this.rejectAll(new CdpError("CDP connection closed"));
      for (const cb of this.closeHooks) {
        try { cb(); } catch { /* ignore */ }
      }
    });
  }

  private rejectAll(err: Error): void {
    const waiters = this.openWaiters.splice(0);
    for (const w of waiters) w.reject(err);
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  // ---- Hook registration (for Fetch / Debugger engines) -----------------
  onCdpEvent(cb: CdpEventHandler): () => void {
    this.eventHandlers.add(cb);
    return () => this.eventHandlers.delete(cb);
  }

  onTargetAttach(cb: TargetAttachHook): () => void {
    this.attachHooks.add(cb);
    return () => this.attachHooks.delete(cb);
  }

  onTargetDetach(cb: TargetDetachHook): () => void {
    this.detachHooks.add(cb);
    return () => this.detachHooks.delete(cb);
  }

  onClose(cb: CdpCloseHook): () => void {
    this.closeHooks.add(cb);
    return () => this.closeHooks.delete(cb);
  }

  // ---- Inbound frame dispatch -------------------------------------------
  private dispatch(msg: Rec): void {
    if ("id" in msg && typeof msg["id"] === "number") {
      const cid = msg["id"] as number;
      const p = this.pending.get(cid);
      if (p) {
        this.pending.delete(cid);
        clearTimeout(p.timer);
        if ("error" in msg) {
          p.reject(new CdpError(`${p.method}: ${JSON.stringify(msg["error"])}`));
        } else {
          p.resolve((msg["result"] || {}) as Rec);
        }
      }
      return;
    }

    const method = String(msg["method"] || "");
    const params = (msg["params"] || {}) as Rec;
    const sessionId = typeof msg["sessionId"] === "string" ? (msg["sessionId"] as string) : undefined;

    if (method === "Target.attachedToTarget") {
      this.onAttachedToTarget(params, sessionId);
    } else if (method === "Target.detachedFromTarget") {
      this.onDetachedFromTarget(params);
    } else if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
      this.upsertTargetInfo((params["targetInfo"] || {}) as Rec, null, null);
    } else if (method === "Target.targetDestroyed") {
      const tid = String(params["targetId"] || "");
      const existing = this.targetsById.get(tid);
      if (existing) {
        existing.alive = false;
        existing.detached_at = Date.now();
        if (existing.session_id) {
          this.sessionToTargetId.delete(existing.session_id);
          this.initializedSessions.delete(existing.session_id);
          existing.session_id = null;
        }
      }
    } else if (method.startsWith("Network.")) {
      this.events.push(msg);
      this.onNetworkEvent(method, params);
    } else if (method === "Page.loadEventFired") {
      this.events.push(msg);
    }

    for (const cb of this.eventHandlers) {
      try {
        cb(method, params, sessionId);
      } catch {
        /* isolate listener failures */
      }
    }
  }

  private upsertTargetInfo(
    info: Rec,
    sessionId: string | null,
    parentId: string | null,
  ): TargetEntry | null {
    const targetId = String(info["targetId"] || "");
    if (!targetId) return null;
    const existing = this.targetsById.get(targetId);
    const now = Date.now();
    const entry: TargetEntry = existing || {
      target_id: targetId,
      session_id: null,
      type: String(info["type"] || "other"),
      url: String(info["url"] || ""),
      title: String(info["title"] || ""),
      parent_id: parentId,
      alive: true,
      attached_at: null,
    };
    if (typeof info["type"] === "string") entry.type = info["type"];
    if (typeof info["url"] === "string") entry.url = info["url"];
    if (typeof info["title"] === "string") entry.title = info["title"];
    if (parentId && !entry.parent_id) entry.parent_id = parentId;
    if (sessionId) {
      entry.session_id = sessionId;
      entry.alive = true;
      if (entry.attached_at === null) entry.attached_at = now;
      this.sessionToTargetId.set(sessionId, targetId);
    }
    this.targetsById.set(targetId, entry);
    return entry;
  }

  private onAttachedToTarget(params: Rec, parentSessionId?: string): void {
    const childSessionId = typeof params["sessionId"] === "string" ? (params["sessionId"] as string) : "";
    const targetInfo = (params["targetInfo"] || {}) as Rec;
    const waitingForDebugger = Boolean(params["waitingForDebugger"]);
    if (!childSessionId) return;

    const parentTargetId = parentSessionId
      ? (this.sessionToTargetId.get(parentSessionId) || null)
      : null;
    const entry = this.upsertTargetInfo(targetInfo, childSessionId, parentTargetId);
    if (!entry) return;

    if (this.initializedSessions.has(childSessionId)) {
      if (waitingForDebugger) {
        void this.sendOnSession(childSessionId, "Runtime.runIfWaitingForDebugger", {}, 3000).catch(() => {});
      }
      return;
    }
    this.initializedSessions.add(childSessionId);

    void this.handleNewTargetSession(entry, childSessionId, waitingForDebugger);
  }

  private async handleNewTargetSession(
    entry: TargetEntry,
    childSessionId: string,
    waitingForDebugger: boolean,
  ): Promise<void> {
    try {
      const work = (async () => {
        // Recursive auto-attach for nested iframes / workers spawned inside child targets.
        if (entry.type === "page" || entry.type === "iframe" || entry.type === "worker") {
          try {
            await this.sendOnSession(childSessionId, "Target.setAutoAttach", {
              autoAttach: true,
              waitForDebuggerOnStart: this.waitForDebuggerHolds.size > 0,
              flatten: true,
            }, 1500);
          } catch {
            /* some target types reject nested setAutoAttach */
          }
        }
        for (const hook of this.attachHooks) {
          try {
            await hook(entry, waitingForDebugger);
          } catch {
            /* isolate attach hook failure */
          }
        }
      })();
      // Bound attach hook setup so waitingForDebugger targets ALWAYS resume promptly.
      await Promise.race([work, sleepAsync(ATTACH_HOOK_TIMEOUT_MS)]);
    } finally {
      if (waitingForDebugger && !this.closed) {
        await this.sendOnSession(childSessionId, "Runtime.runIfWaitingForDebugger", {}, 3000).catch(() => {});
      }
    }
  }

  private onDetachedFromTarget(params: Rec): void {
    const sid = typeof params["sessionId"] === "string" ? (params["sessionId"] as string) : "";
    const explicitTid = typeof params["targetId"] === "string" ? (params["targetId"] as string) : "";
    const tid = explicitTid || (sid ? (this.sessionToTargetId.get(sid) || "") : "");

    if (sid) {
      this.sessionToTargetId.delete(sid);
      this.initializedSessions.delete(sid);
      this.pageEnabledSessions.delete(sid);
      if (this.pageSession === sid) {
        this.pageSession = null;
      }
    }
    if (tid) {
      const entry = this.targetsById.get(tid);
      if (entry) {
        entry.alive = false;
        entry.detached_at = Date.now();
        if (!sid || entry.session_id === sid) {
          entry.session_id = null;
        }
        if (sid) {
          for (const cb of this.detachHooks) {
            try { cb(entry, sid); } catch { /* ignore */ }
          }
        }
      }
    }
  }

  private async ensureOpen(timeoutMs = 10000): Promise<void> {
    if (this.ws.readyState === WebSocketLib.OPEN) return;
    if (this.connFailure) {
      throw new CdpError(`CDP connect failed: ${this.connFailure.message}`);
    }
    if (this.closed || this.ws.readyState !== WebSocketLib.CONNECTING) {
      throw new CdpError(`CDP connection closed (${this.ws.readyState})`);
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.openWaiters.indexOf(waiter);
        if (idx >= 0) this.openWaiters.splice(idx, 1);
        reject(new CdpError(`CDP connect ${this.wsUrl} timeout`));
      }, timeoutMs);
      timer.unref?.();
      const waiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (err: Error) => { clearTimeout(timer); reject(err); },
      };
      this.openWaiters.push(waiter);
    });
  }

  // ---- Low-level RPC ----------------------------------------------------
  call(method: string, params?: Rec | null, timeoutMs = EVAL_TIMEOUT_MS): Promise<Rec> {
    return this.rawCall(method, params || {}, timeoutMs);
  }

  sendOnSession(
    sessionId: string,
    method: string,
    params?: Rec | null,
    timeoutMs = EVAL_TIMEOUT_MS,
  ): Promise<Rec> {
    return this.rawCall(method, params || {}, timeoutMs, sessionId);
  }

  private async rawCall(
    method: string, params: Rec, timeoutMs: number, sessionId?: string,
  ): Promise<Rec> {
    await this.ensureOpen();
    if (this.closed || this.ws.readyState !== WebSocketLib.OPEN) {
      throw new CdpError(`${method}: connection closed`);
    }
    const cid = ++this._id;
    const payload: Rec = { id: cid, method, params };
    if (sessionId !== undefined) payload["sessionId"] = sessionId;

    return await new Promise<Rec>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(cid);
        reject(new CdpError(`${method}: timeout after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(cid, { method, resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(cid);
        reject(new CdpError(`${method}: send failed: ${(e as Error).message}`));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const cb of this.closeHooks) {
      try { cb(); } catch { /* ignore */ }
    }
    this.rejectAll(new CdpError("CDP client closed"));
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }

  // ---- Multi-Target Management (Target.setAutoAttach) -------------------
  getTargetBySession(sessionId?: string): TargetEntry | null {
    if (!sessionId) return null;
    const tid = this.sessionToTargetId.get(sessionId);
    return tid ? (this.targetsById.get(tid) || null) : null;
  }

  getTarget(targetId: string): TargetEntry | null {
    return this.targetsById.get(targetId) || null;
  }

  getMainPageTargetId(): string | null {
    return this.pageTargetId;
  }

  getAttachedTargets(): TargetEntry[] {
    const out: TargetEntry[] = [];
    for (const entry of this.targetsById.values()) {
      if (entry.alive && entry.session_id) {
        out.push({ ...entry });
      }
    }
    return out;
  }

  async setWaitForDebuggerHold(owner: string, active: boolean): Promise<void> {
    const before = this.waitForDebuggerHolds.size > 0;
    if (active) this.waitForDebuggerHolds.add(owner);
    else this.waitForDebuggerHolds.delete(owner);
    const after = this.waitForDebuggerHolds.size > 0;
    if (before !== after) {
      await this.syncAutoAttachAllSessions();
    }
  }

  private async syncAutoAttachAllSessions(): Promise<void> {
    const wait = this.waitForDebuggerHolds.size > 0;
    for (const entry of this.targetsById.values()) {
      if (!entry.alive || !entry.session_id) continue;
      if (entry.type !== "page" && entry.type !== "iframe" && entry.type !== "worker") continue;
      try {
        await this.sendOnSession(entry.session_id, "Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: wait,
          flatten: true,
        }, 2000);
      } catch {
        /* ignore detached or unsupported target */
      }
    }
  }

  async ensureAutoAttach(): Promise<void> {
    if (!this.pageSession) {
      await this.attachPageSession(10000);
    }
    if (!this.discoverEnabled) {
      try {
        await this.call("Target.setDiscoverTargets", { discover: true }, 5000);
        this.discoverEnabled = true;
      } catch {
        /* ignore */
      }
    }
    await this.syncAutoAttachAllSessions();
  }

  async listTargets(refresh = true, includeDetached = false): Promise<TargetEntry[]> {
    await this.ensureAutoAttach();
    if (refresh) {
      try {
        const res = await this.call("Target.getTargets", {}, 5000);
        const infos = (res["targetInfos"] || []) as Rec[];
        const seenLive = new Set<string>();
        for (const info of infos) {
          const tid = String(info["targetId"] || "");
          if (!tid) continue;
          seenLive.add(tid);
          const existing = this.targetsById.get(tid);
          const entry = this.upsertTargetInfo(
            info,
            existing?.session_id || null,
            existing?.parent_id || null,
          );
          if (entry) entry.alive = true;
        }
        for (const entry of this.targetsById.values()) {
          if (!seenLive.has(entry.target_id) && !entry.session_id) {
            entry.alive = false;
          }
        }
      } catch {
        /* fall back to cached registry */
      }
    }
    const out: TargetEntry[] = [];
    for (const entry of this.targetsById.values()) {
      if (includeDetached || entry.alive) {
        out.push({ ...entry });
      }
    }
    return out;
  }

  async ensureTargetSession(targetId: string, timeoutMs = 10000): Promise<string> {
    const existing = this.targetsById.get(targetId);
    if (existing && existing.alive && existing.session_id) {
      return existing.session_id;
    }
    // Try on-demand attach (e.g. ServiceWorker / SharedWorker / secondary page discovered via getTargets)
    try {
      const res = await this.call(
        "Target.attachToTarget",
        { targetId, flatten: true },
        timeoutMs,
      );
      const sess = res["sessionId"] as string | undefined;
      if (!sess) throw new CdpError(`Target.attachToTarget returned no sessionId for ${targetId}`);
      const entry = this.targetsById.get(targetId);
      if (entry) {
        entry.session_id = sess;
        entry.alive = true;
        entry.attached_at = Date.now();
        this.sessionToTargetId.set(sess, targetId);
      } else {
        this.upsertTargetInfo({ targetId, type: "other" }, sess, null);
      }
      this.initializedSessions.add(sess);
      // Enable auto-attach on newly attached target as well
      await this.sendOnSession(sess, "Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: this.waitForDebuggerHolds.size > 0,
        flatten: true,
      }, 1500).catch(() => {});
      return sess;
    } catch (e) {
      if (existing) {
        existing.alive = false;
        existing.session_id = null;
      }
      throw new CdpError(
        `Target '${targetId}' is detached or unavailable: ${(e as Error).message}`,
      );
    }
  }

  private async attachPageSession(timeoutMs = 10000): Promise<string> {
    const res = await this.call("Target.getTargets", {}, timeoutMs);
    let pageInfo: Rec | null = null;
    for (const t of ((res["targetInfos"] || []) as Rec[])) {
      this.upsertTargetInfo(t, null, null);
      if (!pageInfo && t["type"] === "page") {
        pageInfo = t;
      }
    }
    if (!pageInfo) throw new CdpError("no page target found");
    const pageId = String(pageInfo["targetId"]);
    const res2 = await this.call(
      "Target.attachToTarget", { targetId: pageId, flatten: true }, timeoutMs);
    const sess = res2["sessionId"] as string | undefined;
    if (!sess) throw new CdpError(`attachToTarget failed: ${JSON.stringify(res2)}`);
    this.pageSession = sess;
    this.pageTargetId = pageId;
    this.upsertTargetInfo(pageInfo, sess, null);
    this.initializedSessions.add(sess);

    // Enable auto-attach on the main page target so cross-origin iframes and Workers are tracked automatically.
    try {
      await this.sendOnSession(sess, "Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: this.waitForDebuggerHolds.size > 0,
        flatten: true,
      }, 3000);
    } catch {
      /* ignore */
    }
    if (!this.discoverEnabled) {
      try {
        await this.call("Target.setDiscoverTargets", { discover: true }, 3000);
        this.discoverEnabled = true;
      } catch {
        /* ignore */
      }
    }
    return sess;
  }

  async pageCall(
    method: string, params?: Rec | null, timeoutMs = EVAL_TIMEOUT_MS,
    _retry = true,
  ): Promise<Rec> {
    if (!this.pageSession) {
      await this.attachPageSession(Math.max(timeoutMs, 10000));
    }
    const sess = this.pageSession!;
    try {
      return await this.rawCall(method, params || {}, timeoutMs, sess);
    } catch (e) {
      if (e instanceof CdpError && _retry &&
          (e.message.includes("ession") || e.message.includes("-32000") ||
           e.message.includes("-32601"))) {
        this.pageSession = null;
        return await this.pageCall(method, params, timeoutMs, false);
      }
      throw e;
    }
  }

  async targetCall(
    targetId: string | undefined,
    method: string,
    params?: Rec | null,
    timeoutMs = EVAL_TIMEOUT_MS,
  ): Promise<Rec> {
    if (!targetId || targetId === "page" || targetId === this.pageTargetId) {
      return await this.pageCall(method, params, timeoutMs);
    }
    const sess = await this.ensureTargetSession(targetId, Math.max(timeoutMs, 5000));
    try {
      return await this.rawCall(method, params || {}, timeoutMs, sess);
    } catch (e) {
      if (e instanceof CdpError &&
          (e.message.includes("ession") || e.message.includes("-32000") ||
           e.message.includes("Target closed") || e.message.includes("detached"))) {
        const entry = this.targetsById.get(targetId);
        if (entry) {
          entry.alive = false;
          entry.session_id = null;
        }
        throw new CdpError(`Target '${targetId}' detached during ${method}: ${e.message}`);
      }
      throw e;
    }
  }

  // ---- Page ------------------------------------------------------------
  private async ensurePageEnabled(timeoutMs: number, targetId?: string): Promise<void> {
    const sess = (!targetId || targetId === "page" || targetId === this.pageTargetId)
      ? (this.pageSession || await this.attachPageSession(Math.max(timeoutMs, 10000)))
      : await this.ensureTargetSession(targetId, Math.max(timeoutMs, 5000));
    if (this.pageEnabledSessions.has(sess)) return;
    await this.rawCall("Page.enable", {}, Math.min(timeoutMs, 5000), sess);
    this.pageEnabledSessions.add(sess);
  }

  async addScriptToEvaluateOnNewDocument(
    source: string,
    timeoutMs = 10000,
    targetId?: string,
  ): Promise<Rec> {
    await this.ensurePageEnabled(timeoutMs, targetId);
    return await this.targetCall(targetId, "Page.addScriptToEvaluateOnNewDocument", { source }, timeoutMs);
  }

  async navigate(url: string, timeoutMs = 30000, targetId?: string): Promise<Rec> {
    await this.ensurePageEnabled(timeoutMs, targetId);
    this.events.push({ method: "__navigate_start__" });
    const res = await this.targetCall(targetId, "Page.navigate", { url }, timeoutMs);
    if (!targetId || targetId === "page" || targetId === this.pageTargetId) {
      await this.waitLoadEvent(Date.now() + timeoutMs);
    }
    return res;
  }

  private async waitLoadEvent(deadline: number): Promise<boolean> {
    while (Date.now() < deadline) {
      for (let i = this.events.length - 1; i >= 0; i--) {
        const ev = this.events[i];
        if (ev["method"] === "Page.loadEventFired") return true;
        if (ev["method"] === "__navigate_start__") break;
      }
      await sleepAsync(50);
    }
    return false;
  }

  async waitNetworkIdle(deadlineS = 5.0, quietMs = 500): Promise<boolean> {
    let lastEvent = Date.now();
    const deadline = Date.now() + deadlineS * 1000;
    while (Date.now() < deadline) {
      const n = this.events.length;
      if (n !== this.lastEvCount) {
        this.lastEvCount = n;
        lastEvent = Date.now();
      } else if (Date.now() - lastEvent >= quietMs) {
        return true;
      }
      await sleepAsync(100);
    }
    return false;
  }

  // ---- Runtime (single-shot, no Runtime.enable) -------------------------
  evaluate(
    expression: string, awaitPromise = false, returnByValue = true,
    timeoutMs = EVAL_TIMEOUT_MS,
    targetId?: string,
  ): Promise<Rec> {
    return this.targetCall(targetId, "Runtime.evaluate", {
      expression,
      returnByValue,
      awaitPromise,
    }, timeoutMs);
  }

  // ---- Network fallback (explicit enable only) --------------------------
  async enableNetwork(): Promise<void> {
    if (!this.networkEnabled) {
      await this.pageCall("Network.enable", {}, 5000);
      this.networkEnabled = true;
    }
  }

  private onNetworkEvent(method: string, p: Rec): void {
    const rid = p["requestId"] as string | undefined;
    if (rid === undefined) return;
    let f = this.flows.get(rid);
    if (f === undefined) {
      f = { request_id: rid };
      this.flows.set(rid, f);
    }
    if (method === "Network.requestWillBeSent") {
      const req = (p["request"] || {}) as Rec;
      Object.assign(f, {
        request_key: rid,
        url: (req["url"] as string) || "",
        method: (req["method"] as string) || "",
        headers: (req["headers"] || {}) as Rec,
        ts_start_ms: p["timestamp"],
        initiator: ((p["initiator"] || {}) as Rec)["type"],
        redirect_hops: 0,
      });
      const redir = p["redirectResponse"];
      if (redir !== undefined && redir !== null) {
        f["redirect_hops"] = ((f["redirect_hops"] as number) || 0) + 1;
        const chain = (f["redirect_chain"] || []) as Rec[];
        chain.push({ url: (redir as Rec)["url"], status: (redir as Rec)["status"] });
        f["redirect_chain"] = chain;
      }
    } else if (method === "Network.responseReceived") {
      const resp = (p["response"] || {}) as Rec;
      Object.assign(f, {
        status: resp["status"],
        resp_headers: (resp["headers"] || {}) as Rec,
        from_cache: !!(resp["fromDiskCache"] || resp["fromPrefetchCache"]),
        from_service_worker: !!resp["fromServiceWorker"],
        mime_type: resp["mimeType"],
        ts_end_ms: p["timestamp"],
      });
    } else if (method === "Network.loadingFinished") {
      Object.assign(f, {
        resp_bytes: p["encodedDataLength"],
        finished: true,
        ts_end_ms: p["timestamp"],
      });
    } else if (method === "Network.loadingFailed") {
      Object.assign(f, {
        failed: true,
        error_text: p["errorText"],
        finished: true,
        ts_end_ms: p["timestamp"],
      });
    }
  }

  getFlow(requestId: string): Rec | null {
    return this.flows.get(requestId) || null;
  }

  flowsSnapshot(): Rec[] {
    return [...this.flows.values()].map((v) => ({ ...v }));
  }

  getResponseBody(requestId: string, timeoutMs = 5000): Promise<Rec> {
    return this.pageCall("Network.getResponseBody", { requestId }, timeoutMs);
  }

  eventsSnapshot(): Rec[] {
    return [...this.events];
  }

  set eventListVisible(_: boolean) { /* noop holder */ }
  get eventsLength(): number { return this.events.length; }
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
