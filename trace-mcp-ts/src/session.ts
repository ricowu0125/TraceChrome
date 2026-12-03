/** SessionManager（设计文档 §7.1/§7.4）——Python 版 1:1 移植。
 *
 * 状态机：created → launching → running → stopped|crashed → archived
 * 一轮浏览 = 一个 session = 一个 trace_root = <mcp_root>/sessions/<UTC>-<短id>/。
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { randomUUID } from "crypto";
import { AsyncLocalStorage } from "async_hooks";

export interface McpRequestContext {
  mcpSessionId?: string;
}

const mcpContextStorage = new AsyncLocalStorage<McpRequestContext>();

export function runWithMcpContext<T>(ctx: McpRequestContext, fn: () => T): T {
  return mcpContextStorage.run(ctx, fn);
}

export function currentMcpSessionId(): string | undefined {
  return mcpContextStorage.getStore()?.mcpSessionId;
}

export const CHROME_BIN_DEFAULT = "/data/chromium/src/out/Default/chrome";
export const MCP_ROOT_DEFAULT = path.join(os.homedir(), "Downloads", "TraceChromeLog");

export const STATE_CREATED = "created";
export const STATE_LAUNCHING = "launching";
export const STATE_RUNNING = "running";
export const STATE_STOPPED = "stopped";
export const STATE_CRASHED = "crashed";
export const STATE_ARCHIVED = "archived";

export function utcStamp(): string {
  // %Y%m%dT%H%M%SZ（UTC）
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}` +
    `T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  );
}

export interface Session {
  session_id: string;
  trace_root: string;
  state: string;
  created: string;
  chrome_pid: number | null;
  chrome_pgid: number | null;
  profile: string | null; // profile 名（或 "custom"）
  effective_env: Record<string, string>;
  pending_profile: unknown; // set_trace_config 未运行场景
  devtools_ws: string | null;
  devtools_port: number | null;
  url_history: string[];
  gate_path: string | null;
  gate_open: boolean | null;
  gate_session: number | null;
  exit_code: number | null;
  last_error: string | null;
}

export function sessionToDict(s: Session): Record<string, unknown> {
  return {
    session_id: s.session_id,
    state: s.state,
    created: s.created,
    trace_root: s.trace_root,
    chrome_pid: s.chrome_pid,
    chrome_pgid: s.chrome_pgid,
    profile: s.profile,
    url_history: s.url_history,
    devtools_ws: s.devtools_ws,
    gate_open: s.gate_open,
    exit_code: s.exit_code,
    last_error: s.last_error,
  };
}

function newSession(sessionId: string, traceRoot: string): Session {
  return {
    session_id: sessionId,
    trace_root: traceRoot,
    state: STATE_CREATED,
    created: utcStamp(),
    chrome_pid: null,
    chrome_pgid: null,
    profile: null,
    effective_env: {},
    pending_profile: null,
    devtools_ws: null,
    devtools_port: null,
    url_history: [],
    gate_path: null,
    gate_open: null,
    gate_session: null,
    exit_code: null,
    last_error: null,
  };
}

export class UnknownSessionError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "UnknownSessionError";
  }
}

export class SessionManager {
  mcpRoot: string;
  chromeBin: string;
  sessionsDir: string;
  registryPath: string;
  sessions: Map<string, Session>;
  private clientDefaultSession = new Map<string, string>(); // Mcp-Session-Id -> browser session_id

  constructor(mcpRoot?: string | null, chromeBin: string = CHROME_BIN_DEFAULT) {
    this.mcpRoot = mcpRoot || process.env.TRACE_MCP_ROOT || MCP_ROOT_DEFAULT;
    this.chromeBin = chromeBin;
    this.sessionsDir = path.join(this.mcpRoot, "sessions");
    this.registryPath = path.join(this.mcpRoot, "sessions.json");
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.sessions = new Map();
    this.loadRegistry();
  }

  bindClientSession(mcpSessionId: string | undefined, sessionId: string): void {
    if (!mcpSessionId || !sessionId) return;
    this.clientDefaultSession.set(mcpSessionId, sessionId);
  }

  unbindClientSession(sessionId: string): void {
    for (const [k, v] of this.clientDefaultSession.entries()) {
      if (v === sessionId) this.clientDefaultSession.delete(k);
    }
  }

  getClientSessionId(mcpSessionId?: string): string | undefined {
    const id = mcpSessionId || currentMcpSessionId();
    return id ? this.clientDefaultSession.get(id) : undefined;
  }

  // ---- 注册表持久化 ----------------------------------------------------
  private loadRegistry(): void {
    try {
      const data = JSON.parse(fs.readFileSync(this.registryPath, "utf8"));
      for (const rec of (data["sessions"] || []) as Array<Record<string, unknown>>) {
        const s = newSession(String(rec["session_id"]), String(rec["trace_root"]));
        s.state = (rec["state"] as string) || STATE_STOPPED;
        s.created = (rec["created"] as string) || "";
        s.chrome_pid = (rec["chrome_pid"] as number) ?? null;
        s.chrome_pgid = (rec["chrome_pgid"] as number) ?? null;
        s.profile = (rec["profile"] as string) ?? null;
        s.effective_env = (rec["effective_env"] as Record<string, string>) || {};
        s.devtools_ws = (rec["devtools_ws"] as string) ?? null;
        s.devtools_port = (rec["devtools_port"] as number) ?? null;
        s.url_history = (rec["url_history"] as string[]) || [];
        s.gate_open = (rec["gate_open"] as boolean) ?? null;
        s.exit_code = (rec["exit_code"] as number) ?? null;
        s.last_error = (rec["last_error"] as string) ?? null;
        this.sessions.set(s.session_id, s);
      }
    } catch {
      /* 无注册表/损坏 → 空启动 */
    }
  }

  private saveRegistry(): void {
    fs.mkdirSync(path.dirname(this.registryPath), { recursive: true });
    const tmp = `${this.registryPath}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
    const payload = {
      sessions: [...this.sessions.values()].map(sessionToDict),
    };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 1), "utf8");
    fs.renameSync(tmp, this.registryPath);
  }

  // ---- 会话生命周期 -----------------------------------------------------
  newSession(): Session {
    const sid = randomUUID().replace(/-/g, "").slice(0, 8);
    const traceRoot = path.join(this.sessionsDir, `${utcStamp()}-${sid}`);
    fs.mkdirSync(traceRoot, { recursive: true });
    const s = newSession(sid, traceRoot);
    this.sessions.set(sid, s);
    this.saveRegistry();
    return s;
  }

  get(sessionId?: string | null, mcpSessionId?: string): Session {
    /**
     * 解析目标会话（多 Agent 并发安全）：
     * 1. 显式传入 session_id → 精确查找；
     * 2. 未传 session_id 且当前 HTTP 客户端（Mcp-Session-Id）已绑定自身浏览器会话 → 优先返回该客户端自己的会话；
     * 3. 否则若全局仅有 1 个 running/launching 会话 → 返回该唯一运行会话；
     * 4. 若全局存在 >=2 个 running/launching 会话且当前客户端未绑定 → 显式抛错拒绝，绝不静默串台；
     * 5. 若无运行中会话 → 回退最近创建的会话（方便离线复盘）。
     */
    if (sessionId) {
      const s = this.sessions.get(sessionId);
      if (s === undefined) {
        throw new UnknownSessionError(`unknown session_id '${sessionId}'`);
      }
      return s;
    }
    const boundSid = this.getClientSessionId(mcpSessionId);
    if (boundSid) {
      const bound = this.sessions.get(boundSid);
      if (bound !== undefined) return bound;
    }
    const running = [...this.sessions.values()].filter(
      (s) => s.state === STATE_RUNNING || s.state === STATE_LAUNCHING);
    if (running.length === 1) return running[0];
    if (running.length >= 2) {
      const ids = running.map((s) => s.session_id).join(", ");
      throw new UnknownSessionError(
        `multiple running sessions (${ids}); pass session_id explicitly to avoid cross-agent interference`,
      );
    }
    if (this.sessions.size === 0) {
      throw new UnknownSessionError("no sessions; call browser_start first");
    }
    // 最近创建（created 同串 → 插入序，与 Python max 语义一致）
    let best: Session | null = null;
    for (const s of this.sessions.values()) {
      if (best === null || s.created > best.created) best = s;
    }
    return best as Session;
  }

  setState(s: Session, state: string, kw: Partial<Session> = {}): void {
    s.state = state;
    Object.assign(s, kw);
    this.saveRegistry();
  }

  listSessions(): Array<Record<string, unknown>> {
    return [...this.sessions.values()]
      .sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : 0))
      .map(sessionToDict);
  }
}
