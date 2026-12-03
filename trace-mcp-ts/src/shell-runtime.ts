/** Runtime wiring for the MCP HTTP server daemon (`node dist/node-main.js`).
 *
 * Holds: one SessionManager, one McpServerCore, the HTTP transport on
 * 127.0.0.1, and the port-discovery file (`mcp-port.json`) under dataDir.
 */
import * as fs from "fs";
import * as path from "path";
import { SessionManager } from "./session";
import { McpServerCore } from "./server";
import { startHttpTransport, HttpTransportHandle } from "./http-transport";
import { ShellConfig, countTraceFiles } from "./shell-state";

export interface DiscoveryFile {
  schema: number;
  server: string;
  transport: "streamable-http";
  url: string;
  port: number;
  pid: number;
  started: string;
  claudeAddCommand: string;
}

export interface RuntimeEvents {
  onLog?(line: string): void;
  onMcpUp?(info: { port: number; url: string; discoveryPath: string; command: string }): void;
}

export class ShellRuntime {
  readonly dataDir: string;
  cfg: ShellConfig;
  mgr: SessionManager;
  core: McpServerCore;
  http: HttpTransportHandle | null = null;
  discoveryPath: string | null = null;
  private events: RuntimeEvents;
  private logs: string[] = [];

  constructor(dataDir: string, cfg: ShellConfig, events: RuntimeEvents = {}) {
    this.dataDir = dataDir;
    this.cfg = cfg;
    this.events = events;
    fs.mkdirSync(cfg.traceDir, { recursive: true });
    this.mgr = new SessionManager(cfg.traceDir, cfg.chromeBin);
    this.core = new McpServerCore(this.mgr, "trace");
    this.log(`SessionManager root=${cfg.traceDir} chrome=${cfg.chromeBin}`);
  }

  log(line: string): void {
    const stamped = `${new Date().toISOString()} ${line}`;
    this.logs.push(stamped);
    if (this.logs.length > 500) this.logs.shift();
    this.events.onLog?.(stamped);
  }

  recentLogs(): string[] {
    return [...this.logs];
  }

  async startMcpHttp(): Promise<void> {
    const envPort = Number(process.env.TRACE_MCP_PORT || "");
    const port = Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : 0;
    this.http = await startHttpTransport(this.core, {
      host: "127.0.0.1",
      port,
      logger: (l) => this.log(l),
    });
    const cmd = `claude mcp add --transport http trace ${this.http.url}`;
    const discovery: DiscoveryFile = {
      schema: 1,
      server: "trace",
      transport: "streamable-http",
      url: this.http.url,
      port: this.http.port,
      pid: process.pid,
      started: new Date().toISOString(),
      claudeAddCommand: cmd,
    };
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.discoveryPath = path.join(this.dataDir, "mcp-port.json");
    const tmp = `${this.discoveryPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(discovery, null, 2), "utf8");
    fs.renameSync(tmp, this.discoveryPath);
    this.log(`MCP HTTP up: ${this.http.url} (discovery: ${this.discoveryPath})`);
    this.events.onMcpUp?.({
      port: this.http.port,
      url: this.http.url,
      discoveryPath: this.discoveryPath,
      command: cmd,
    });
  }

  async uiStartSession(url?: string): Promise<Record<string, unknown>> {
    const res = await this.core.callTool("browser_start", {
      url: url || undefined,
      trace_profile: this.cfg.profile,
      headless: this.cfg.headless,
    });
    const text = res.content[0]?.text || "";
    this.log(`ui session start (profile=${this.cfg.profile}): ${text.slice(0, 300)}`);
    let structured: Record<string, unknown> = {};
    try {
      structured = JSON.parse(text);
    } catch {
      structured = { error: text };
    }
    return structured;
  }

  async uiStopSession(sessionId?: string): Promise<Record<string, unknown>> {
    const args: Record<string, unknown> = {};
    if (sessionId) args.session_id = sessionId;
    const res = await this.core.callTool("browser_stop", args);
    const text = res.content[0]?.text || "";
    this.log(`ui session stop: ${text.slice(0, 300)}`);
    let structured: Record<string, unknown> = {};
    try {
      structured = JSON.parse(text);
    } catch {
      structured = { error: text };
    }
    return structured;
  }

  uiSnapshot(): Record<string, unknown> {
    const sessions = (this.mgr.listSessions() as Array<Record<string, any>>).map((s) => ({
      session_id: s.session_id,
      state: s.state,
      profile: s.profile,
      chrome_pid: s.chrome_pid,
      trace_root: s.trace_root,
      created: s.created,
      files: countTraceFiles(String(s.trace_root || "")),
    }));
    return {
      sessions,
      mcp: {
        up: !!this.http,
        url: this.http?.url || null,
        port: this.http?.port || null,
        discoveryPath: this.discoveryPath,
        claudeAddCommand: this.http
          ? `claude mcp add --transport http trace ${this.http.url}`
          : null,
      },
      config: this.cfg,
    };
  }

  async shutdown(): Promise<void> {
    for (const s of [...this.mgr.sessions.values()]) {
      if (s.state === "running" || s.state === "launching") {
        this.log(`shutdown: stopping session ${s.session_id}`);
        try {
          await this.core.callTool("browser_stop", { session_id: s.session_id, grace_ms: 1500 });
        } catch (e) {
          this.log(`shutdown: stop error ${String((e as Error).message)}`);
        }
      }
    }
    if (this.http) {
      await this.http.close();
      this.log("MCP HTTP transport closed");
    }
    if (this.discoveryPath) {
      try {
        fs.unlinkSync(this.discoveryPath);
      } catch {
        /* already gone */
      }
    }
  }
}
