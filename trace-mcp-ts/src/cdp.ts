/** 最小 CDP ws client（设计文档 §4.1/§8.6）——Python 版 1:1 移植（ws 库）。
 *
 * 三个关键姿势（全部带过来）：
 *  - Target.attachToTarget(flatten) sessionId 路由（browser ws 上 Page/Runtime/
 *    Network 域不可用）；
 *  - Network.enable 只在兜底/显式请求时开（导航前开=有痕迹代价）；
 *  - suppress_origin：DevTools ws 拒绝 Origin 头（403）——ws 库默认不发 Origin。
 *
 * 接收线程 → ws 'message' 事件；工具 handler 同步语义 → Promise + 短轮询。
 */
import WebSocketLib from "ws";
const WebSocket = WebSocketLib as unknown as typeof WebSocketLib & {
  new (url: string, opts?: Record<string, unknown>): WebSocketLib;
};
import type { RawData } from "ws";
import { EventEmitter } from "events";

export const EVAL_TIMEOUT_MS = 10000;

export class CdpError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "CdpError";
  }
}

type Rec = Record<string, unknown>;

function monotonic(): number {
  return Number(process.hrtime.bigint() / 1000000n);
}

export class CdpClient extends EventEmitter {
  wsUrl: string;
  private ws: WebSocketLib;
  private _id = 0;
  private results = new Map<number, Rec>(); // id → 响应（等待被 call 取走）
  private events: Rec[] = []; // Network.* / Page.loadEventFired 事件缓冲
  private networkEnabled = false;
  private flows = new Map<string, Rec>(); // requestId → flow 拼装
  private pageSession: string | null = null;
  private closed = false;
  private connFailure: Error | null = null;
  private lastEvCount = -1;

  constructor(wsUrl: string) {
    super();
    this.wsUrl = wsUrl;
    this.ws = new WebSocket(wsUrl, {
      // DevTools ws 拒绝带 Origin 的连接（403）——ws 默认不发 Origin，等价 suppress_origin
      perMessageDeflate: false,
      handshakeTimeout: 10000,
    });
    this.ws.on("message", (data: RawData) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg === null || typeof msg !== "object") return;
        this.dispatch(msg as Rec);
      } catch {
        /* 单条消息处理异常不杀接收 */
      }
    });
    this.ws.on("error", (e: Error) => {
      this.connFailure = e;
      this.closed = true;
    });
    this.ws.on("close", () => {
      this.closed = true;
    });
  }

  // ---- 收包分发 ---------------------------------------------------------
  private dispatch(msg: Rec): void {
    if ("id" in msg) {
      this.results.set(msg["id"] as number, msg);
    } else {
      const method = String(msg["method"] || "");
      const params = (msg["params"] || {}) as Rec;
      if (typeof method === "string" && method.startsWith("Network.")) {
        this.events.push(msg);
        this.onNetworkEvent(method, params);
      } else if (method === "Page.loadEventFired") {
        this.events.push(msg);
      }
    }
  }

  /** 等待 ws open（或连接失败）。异步版本——事件循环保持转动，
   * ws 的 open/error/close 事件才能派发（忙等会把 Node 事件循环饿死）。 */
  private async ensureOpen(timeoutMs = 10000): Promise<void> {
    if (this.ws.readyState === WebSocketLib.OPEN) return;
    const t0 = Date.now();
    while (this.ws.readyState === WebSocketLib.CONNECTING) {
      if (Date.now() - t0 > timeoutMs) {
        throw new CdpError(`CDP connect ${this.wsUrl} timeout`);
      }
      if (this.connFailure) {
        throw new CdpError(`CDP connect failed: ${this.connFailure.message}`);
      }
      if (this.closed) {
        throw new CdpError("CDP connection closed before open");
      }
      await sleepAsync(10);
    }
    const ready: number = this.ws.readyState;
    if (ready !== WebSocketLib.OPEN) {
      throw new CdpError(`CDP connect failed (${ready})`);
    }
  }

  // ---- 单发命令 ---------------------------------------------------------
  call(method: string, params?: Rec | null, timeoutMs = EVAL_TIMEOUT_MS): Promise<Rec> {
    return this.rawCall(method, params || {}, timeoutMs);
  }

  private async rawCall(
    method: string, params: Rec, timeoutMs: number, sessionId?: string,
  ): Promise<Rec> {
    await this.ensureOpen();
    const cid = ++this._id;
    const payload: Rec = { id: cid, method, params };
    if (sessionId !== undefined) payload["sessionId"] = sessionId;
    this.ws.send(JSON.stringify(payload));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const msg = this.results.get(cid);
      if (msg !== undefined) {
        this.results.delete(cid);
        if ("error" in msg) {
          const errStr = JSON.stringify(msg["error"]);
          throw new CdpError(`${method}: ${errStr}`);
        }
        return (msg["result"] || {}) as Rec;
      }
      if (this.connFailure) throw new CdpError(`${method}: connection lost`);
      await sleepAsync(5);
    }
    throw new CdpError(`${method}: timeout after ${timeoutMs}ms`);
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* 忽略 */
    }
  }

  // ---- Target/Session 域路由 --------------------------------------------
  private async attachPageSession(timeoutMs = 10000): Promise<string> {
    /** browser ws 上 Page/Runtime/Network 域不可用——先 Target.getTargets +
     * Target.attachToTarget(flatten) 拿 page session，命令走 sessionId 路由。 */
    const res = await this.call("Target.getTargets", {}, timeoutMs);
    let pageId: string | null = null;
    for (const t of ((res["targetInfos"] || []) as Rec[])) {
      if (t["type"] === "page") {
        pageId = t["targetId"] as string;
        break;
      }
    }
    if (!pageId) throw new CdpError("no page target found");
    const res2 = await this.call(
      "Target.attachToTarget", { targetId: pageId, flatten: true }, timeoutMs);
    const sess = res2["sessionId"] as string | undefined;
    if (!sess) throw new CdpError(`attachToTarget failed: ${JSON.stringify(res2)}`);
    this.pageSession = sess;
    return sess;
  }

  async pageCall(
    method: string, params?: Rec | null, timeoutMs = EVAL_TIMEOUT_MS,
    _retry = true,
  ): Promise<Rec> {
    /** 命令发到 page session（sessionId 路由）；session 失效 → 重挂一次再试。 */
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

  // ---- Page ------------------------------------------------------------
  async addScriptToEvaluateOnNewDocument(source: string, timeoutMs = 10000): Promise<Rec> {
    /** 4.1: Page.addScriptToEvaluateOnNewDocument —— 需先 Page.enable 确保导航前执行。 */
    await this.pageCall("Page.enable", {}, timeoutMs);
    return await this.pageCall("Page.addScriptToEvaluateOnNewDocument", { source }, timeoutMs);
  }

  async navigate(url: string, timeoutMs = 30000): Promise<Rec> {
    /** Page.navigate（page session）+ 等 Page.loadEventFired。 */
    this.events.push({ method: "__navigate_start__" });
    const res = await this.pageCall("Page.navigate", { url }, timeoutMs);
    await this.waitLoadEvent(Date.now() + timeoutMs);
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
    /** 等 Network 事件流静默 quiet_ms（Network 兜底开启时有效）。 */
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

  // ---- Runtime（单发，无 enable）----------------------------------------
  evaluate(
    expression: string, awaitPromise = false, returnByValue = true,
    timeoutMs = EVAL_TIMEOUT_MS,
  ): Promise<Rec> {
    return this.pageCall("Runtime.evaluate", {
      expression,
      returnByValue,
      awaitPromise,
    }, timeoutMs);
  }

  // ---- Network 兜底（显式 enable，痕迹代价文档明示）----------------------
  async enableNetwork(): Promise<void> {
    if (!this.networkEnabled) {
      await this.pageCall("Network.enable", {}, 5000);
      this.networkEnabled = true;
    }
  }

  private onNetworkEvent(method: string, p: Rec): void {
    /** Network 事件 → flow 拼装（get_http_flows 兜底数据源）。 */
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

  /** get_websocket_frames CDP 兜底用（events 缓冲快照）。 */
  eventsSnapshot(): Rec[] {
    return [...this.events];
  }

  set eventListVisible(_: boolean) { /* noop holder */ }
  get eventsLength(): number { return this.events.length; }
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
