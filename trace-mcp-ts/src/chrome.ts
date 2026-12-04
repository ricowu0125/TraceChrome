/** ChromeCtl（设计文档 §4.1/§10.1）——Python 版 1:1 移植。
 *
 * spawn（进程组语义 = detached + setsid）+ env 注入 + DevToolsActivePort 轮询。
 * 停止：SIGTERM → grace → SIGKILL 整组（process.kill(-pgid)）。
 */
import * as fs from "fs";
import * as path from "path";
import * as net from "net";
import * as http from "http";
import { spawn, execFileSync, ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { Session, SessionManager } from "./session";

export const DEVTOOLS_POLL_S = 0.2;
export const DEVTOOLS_TIMEOUT_S = 30;

const RESERVED_PORTS = new Map<number, number>(); // port -> expireTsMs (prevents concurrent collisions)

export class ChromeError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ChromeError";
  }
}

function sleepSync(ms: number): void {
  /** 同步 sleeps（Atomics.wait；保留给同步测试辅助）。 */
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pruneReservedPorts(): void {
  const now = Date.now();
  for (const [p, exp] of RESERVED_PORTS.entries()) {
    if (exp <= now) RESERVED_PORTS.delete(p);
  }
}

function reservePortInMemory(port: number): void {
  pruneReservedPorts();
  RESERVED_PORTS.set(port, Date.now() + 15000);
}

export async function pickDevtoolsPortAsync(): Promise<number> {
  /** 异步非阻塞分配空闲 DevTools 端口，并用内存短期预留表避免同毫秒双 Agent 并发撞端口。 */
  pruneReservedPorts();
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const p = typeof addr === "object" && addr ? addr.port : 0;
        srv.close((err) => {
          if (err) reject(err);
          else resolve(p);
        });
      });
    });
    if (Number.isFinite(port) && port > 0 && port <= 65535 && !RESERVED_PORTS.has(port)) {
      reservePortInMemory(port);
      return port;
    }
  }
  throw new ChromeError("failed to reserve a unique DevTools port");
}

function pickDevtoolsPort(): number {
  // 端口 0 是 ChromeDriver 的默认起法，会打开 AutomationControlled，
  // navigator.webdriver 变成 true。先占一个本机端口再交给 Chrome。
  const out = execFileSync(
    "python3",
    ["-c", "import socket\ns=socket.socket()\ns.bind(('127.0.0.1',0))\nprint(s.getsockname()[1])\ns.close()\n"],
    { encoding: "utf8" },
  );
  const port = parseInt(String(out).trim(), 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    throw new ChromeError("failed to reserve a DevTools port");
  }
  reservePortInMemory(port);
  return port;
}

/** 非 0 端口时 Chrome 不写 DevToolsActivePort（只在端口 0 时写）。
 *  /json/version 的 webSocketDebuggerUrl 是固定端口的发现方式。 */
export function parseDevtoolsVersion(body: string): [number, string] | null {
  let rec: unknown;
  try {
    rec = JSON.parse(body);
  } catch {
    return null;
  }
  if (rec === null || typeof rec !== "object") return null;
  const ws = (rec as { webSocketDebuggerUrl?: unknown }).webSocketDebuggerUrl;
  if (typeof ws !== "string" || ws.length === 0) return null;
  let u: URL;
  try {
    u = new URL(ws);
  } catch {
    return null;
  }
  const port = parseInt(u.port, 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
  const wsPath = u.pathname + u.search;
  if (!wsPath.startsWith("/")) return null;
  return [port, wsPath];
}

function readDevtoolsFromHttp(port: number): [number, string] | null {
  let raw: string;
  try {
    raw = execFileSync("/usr/bin/curl", [
      "-fsS", "--max-time", "1",
      `http://127.0.0.1:${port}/json/version`,
    ], { encoding: "utf8" });
  } catch {
    return null;
  }
  return parseDevtoolsVersion(raw);
}

function readDevtoolsFromHttpAsync(port: number): Promise<[number, string] | null> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/json/version", timeout: 1000 },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve(parseDevtoolsVersion(Buffer.concat(chunks).toString("utf8"))));
        res.on("error", () => resolve(null));
      },
    );
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.on("error", () => resolve(null));
  });
}

export function readDevtoolsPort(profileDir: string): [number, string] | null {
  const p = path.join(profileDir, "DevToolsActivePort");
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length < 2) return null;
  const port = parseInt(lines[0], 10);
  if (!Number.isFinite(port)) return null;
  return [port, lines[1]];
}

export function cleanProfileLocks(profileDir: string): string[] {
  /** 清 SingletonLock 等残留（§7.4：启动前强制清，防卡启动）。 */
  const removed: string[] = [];
  if (!fs.existsSync(profileDir) || !fs.statSync(profileDir).isDirectory()) {
    return removed;
  }
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    const p = path.join(profileDir, name);
    try {
      if (fs.existsSync(p) || fs.lstatSync(p)) {
        fs.unlinkSync(p);
        removed.push(p);
      }
    } catch {
      /* lstat ENOENT → 忽略 */
    }
  }
  return removed;
}

export interface StartResult {
  pid: number;
  pgid: number;
  devtools_port: number;
  devtools_ws_path: string;
  devtools_ws: string;
  trace_run_id: string;
  argv: string[];
  env_applied: Record<string, string>;
  removed_locks: string[];
  chrome_log: string;
  proc?: ChildProcess;
}

export function appendAlgoJitFlags(argv: string[], env: NodeJS.ProcessEnv): void {
  // v0.8.0：开启算法纯算或逐字节码追踪时强制禁用 V8 JIT 分层编译，防止热点循环逃逸 Ignition
  const needsNoJit =
    env["MOZ_DOM_ALGO_TRACE"] === "1" ||
    env["MOZ_DOM_JSCALL_OPCODE_TRACE"] === "1" ||
    Boolean(env["MOZ_DOM_JSCALL_OPCODE_URL"]);
  if (!needsNoJit) return;
  const required = ["--no-sparkplug", "--no-maglev", "--no-turbofan"];
  const idx = argv.findIndex((a) => a.startsWith("--js-flags="));
  if (idx >= 0) {
    let cur = argv[idx].slice("--js-flags=".length);
    for (const f of required) {
      if (!cur.includes(f)) cur = cur ? `${cur} ${f}` : f;
    }
    argv[idx] = `--js-flags=${cur}`;
  } else {
    argv.push(`--js-flags=${required.join(" ")}`);
  }
}

export function startChrome(
  mgr: SessionManager,
  s: Session,
  url: string | null | undefined,
  traceEnv: Record<string, string>,
  headless = false,
  extraArgs?: string[] | null,
  timeoutS = 60,
  devtoolsTimeoutS = DEVTOOLS_TIMEOUT_S,
): StartResult {
  /** spawn chrome（进程组）+ 轮询 DevToolsActivePort。不抛异常即成功。 */
  const profileDir = path.join(s.trace_root, "profile");
  fs.mkdirSync(profileDir, { recursive: true });
  const removed = cleanProfileLocks(profileDir);

  const traceRunId = randomUUID().replace(/-/g, "").slice(0, 12);
  const env: NodeJS.ProcessEnv = { ...process.env, ...traceEnv };
  env["MOZ_DOM_TRACE_FILE"] = path.join(s.trace_root, "run.jsonl");
  env["MOZ_DOM_TRACE_RUN_ID"] = traceRunId;
  if (env["MOZ_DOM_TRACE_ASYNC"] === undefined) {
    env["MOZ_DOM_TRACE_ASYNC"] = "0";
  }

  const argv: string[] = [mgr.chromeBin];
  if (headless) {
    argv.push("--headless", "--disable-gpu");
  }
  const devtoolsPort = pickDevtoolsPort();
  argv.push(
    "--no-sandbox", "--no-first-run",
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${devtoolsPort}`,
  );
  if (extraArgs) argv.push(...extraArgs);
  appendAlgoJitFlags(argv, env);
  argv.push(url || "about:blank");

  const chromeLogPath = path.join(s.trace_root, "chrome.log");
  const logf = fs.openSync(chromeLogPath, "a");

  const proc = spawn(argv[0], argv.slice(1), {
    env,
    stdio: ["ignore", logf, logf],
    detached: true,      // start_new_session ⇒ 新进程组（pgid == pid）
    windowsHide: true,
  });
  fs.closeSync(logf);
  proc.unref();

  const chromePid = proc.pid as number;
  s.chrome_pid = chromePid;
  s.chrome_pgid = chromePid;
  s.gate_path = env["MOZ_DOM_TRACE_GATE"] || null;

  const deadline = Date.now() + devtoolsTimeoutS * 1000;
  let portWs: [number, string] | null = null;
  while (Date.now() < deadline) {
    const rc: number | null = proc.exitCode;
    if (rc !== null) {
      throw new ChromeError(
        `chrome exited rc=${rc} before DevTools was ready; see ${chromeLogPath}`);
    }
    // 端口 0 才写 DevToolsActivePort。固定端口用 /json/version。
    portWs = readDevtoolsPort(profileDir) || readDevtoolsFromHttp(devtoolsPort);
    if (portWs) break;
    sleepSync(DEVTOOLS_POLL_S * 1000);
  }
  if (!portWs) {
    killGroup(chromePid);
    throw new ChromeError(
      `DevTools not ready on port ${devtoolsPort} within ${devtoolsTimeoutS}s; see ${chromeLogPath}`);
  }

  const [port, wsPath] = portWs;
  const devtoolsWs = `ws://127.0.0.1:${port}${wsPath}`;
  const envApplied: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith("MOZ_DOM_")) envApplied[k] = v as string;
  }
  return {
    pid: chromePid,
    pgid: chromePid,
    devtools_port: port,
    devtools_ws_path: wsPath,
    devtools_ws: devtoolsWs,
    trace_run_id: traceRunId,
    argv,
    env_applied: envApplied,
    removed_locks: removed,
    chrome_log: chromeLogPath,
    proc,
  };
}

export async function startChromeAsync(
  mgr: SessionManager,
  s: Session,
  url: string | null | undefined,
  traceEnv: Record<string, string>,
  headless = false,
  extraArgs?: string[] | null,
  timeoutS = 60,
  devtoolsTimeoutS = DEVTOOLS_TIMEOUT_S,
): Promise<StartResult> {
  /** 异步非阻塞 spawn chrome + 轮询 /json/version（支持多 Agent 并发启停不卡事件循环）。 */
  const profileDir = path.join(s.trace_root, "profile");
  fs.mkdirSync(profileDir, { recursive: true });
  const removed = cleanProfileLocks(profileDir);

  const traceRunId = randomUUID().replace(/-/g, "").slice(0, 12);
  const env: NodeJS.ProcessEnv = { ...process.env, ...traceEnv };
  env["MOZ_DOM_TRACE_FILE"] = path.join(s.trace_root, "run.jsonl");
  env["MOZ_DOM_TRACE_RUN_ID"] = traceRunId;
  if (env["MOZ_DOM_TRACE_ASYNC"] === undefined) {
    env["MOZ_DOM_TRACE_ASYNC"] = "0";
  }

  const argv: string[] = [mgr.chromeBin];
  if (headless) {
    argv.push("--headless", "--disable-gpu");
  }
  const devtoolsPort = await pickDevtoolsPortAsync();
  argv.push(
    "--no-sandbox", "--no-first-run",
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${devtoolsPort}`,
  );
  if (extraArgs) argv.push(...extraArgs);
  appendAlgoJitFlags(argv, env);
  argv.push(url || "about:blank");

  const chromeLogPath = path.join(s.trace_root, "chrome.log");
  const logf = fs.openSync(chromeLogPath, "a");

  const proc = spawn(argv[0], argv.slice(1), {
    env,
    stdio: ["ignore", logf, logf],
    detached: true,
    windowsHide: true,
  });
  fs.closeSync(logf);
  proc.unref();

  const chromePid = proc.pid as number;
  s.chrome_pid = chromePid;
  s.chrome_pgid = chromePid;
  s.gate_path = env["MOZ_DOM_TRACE_GATE"] || null;

  const deadline = Date.now() + devtoolsTimeoutS * 1000;
  let portWs: [number, string] | null = null;
  while (Date.now() < deadline) {
    const rc: number | null = proc.exitCode;
    if (rc !== null) {
      throw new ChromeError(
        `chrome exited rc=${rc} before DevTools was ready; see ${chromeLogPath}`);
    }
    portWs = readDevtoolsPort(profileDir) || await readDevtoolsFromHttpAsync(devtoolsPort);
    if (portWs) break;
    await sleepAsync(DEVTOOLS_POLL_S * 1000);
  }
  if (!portWs) {
    await killGroupAsync(chromePid);
    throw new ChromeError(
      `DevTools not ready on port ${devtoolsPort} within ${devtoolsTimeoutS}s; see ${chromeLogPath}`);
  }

  const [port, wsPath] = portWs;
  const devtoolsWs = `ws://127.0.0.1:${port}${wsPath}`;
  const envApplied: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith("MOZ_DOM_")) envApplied[k] = v as string;
  }
  return {
    pid: chromePid,
    pgid: chromePid,
    devtools_port: port,
    devtools_ws_path: wsPath,
    devtools_ws: devtoolsWs,
    trace_run_id: traceRunId,
    argv,
    env_applied: envApplied,
    removed_locks: removed,
    chrome_log: chromeLogPath,
    proc,
  };
}

export function groupAlive(pgid: number): boolean {
  /** process.kill(-pgid, 0)：组内任一进程存在即 true。 */
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true; // 组存在但无权限
    return false;
  }
}

export function killGroup(
  pgid: number, graceMs = 3000, sig: NodeJS.Signals = "SIGTERM",
): number | null {
  /** SIGTERM → 等 grace → SIGKILL 整组。返回最终可见退出码（尽力，通常 null）。 */
  try {
    process.kill(-pgid, sig);
  } catch {
    return null; // ESRCH：组已不在
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!groupAlive(pgid)) return null;
    sleepSync(100);
  }
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    /* 组已消失 */
  }
  // 等 SIGKILL 生效
  for (let i = 0; i < 50; i++) {
    if (!groupAlive(pgid)) break;
    sleepSync(100);
  }
  return null;
}

export function waitSilent(traceRoot: string, quietS = 1.0, timeoutS = 10.0): void {
  /** 等 jsonl/bin 尺寸静默 ≥ quietS（同步 writer 进程退出即落盘；§4.1）。 */
  const sizes = (): Map<string, number> => {
    const out = new Map<string, number>();
    const walk = (dir: string) => {
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return;
      }
      for (const fn of names) {
        const p = path.join(dir, fn);
        let st: fs.Stats;
        try {
          st = fs.statSync(p);
        } catch {
          continue;
        }
        if (st.isDirectory()) walk(p);
        else if (fn.endsWith(".jsonl") || fn.endsWith(".bin")) {
          out.set(p, st.size);
        }
      }
    };
    walk(traceRoot);
    return out;
  };

  let last = sizes();
  let lastChange = Date.now();
  const deadline = Date.now() + timeoutS * 1000;
  while (Date.now() < deadline) {
    sleepSync(Math.min(250, quietS * 1000));
    const cur = sizes();
    if (mapEq(cur, last)) {
      if ((Date.now() - lastChange) / 1000 >= quietS) return;
    } else {
      last = cur;
      lastChange = Date.now();
    }
  }
}

export async function killGroupAsync(
  pgid: number, graceMs = 3000, sig: NodeJS.Signals = "SIGTERM",
): Promise<number | null> {
  /** 异步非阻塞 SIGTERM -> 等 grace -> SIGKILL 整组。 */
  try {
    process.kill(-pgid, sig);
  } catch {
    return null;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!groupAlive(pgid)) return null;
    await sleepAsync(100);
  }
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    /* 组已消失 */
  }
  for (let i = 0; i < 50; i++) {
    if (!groupAlive(pgid)) break;
    await sleepAsync(100);
  }
  return null;
}

export async function waitSilentAsync(traceRoot: string, quietS = 1.0, timeoutS = 10.0): Promise<void> {
  /** 异步非阻塞等待 jsonl/bin 尺寸静默 >= quietS。 */
  const sizes = (): Map<string, number> => {
    const out = new Map<string, number>();
    const walk = (dir: string) => {
      let names: string[];
      try { names = fs.readdirSync(dir); } catch { return; }
      for (const fn of names) {
        const p = path.join(dir, fn);
        let st: fs.Stats;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.isDirectory()) walk(p);
        else if (fn.endsWith(".jsonl") || fn.endsWith(".bin")) out.set(p, st.size);
      }
    };
    walk(traceRoot);
    return out;
  };
  let last = sizes();
  let lastChange = Date.now();
  const deadline = Date.now() + timeoutS * 1000;
  while (Date.now() < deadline) {
    await sleepAsync(Math.min(250, quietS * 1000));
    const cur = sizes();
    if (mapEq(cur, last)) {
      if ((Date.now() - lastChange) / 1000 >= quietS) return;
    } else {
      last = cur;
      lastChange = Date.now();
    }
  }
}

function mapEq(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

/** pgrep -f 等价（cleanup 孤儿扫描用）：/proc 下各 pid 的 cmdline 匹配子串，macOS 回退 /usr/bin/pgrep。 */
export function pgrepF(pattern: string): number[] {
  const out: number[] = [];
  const dir = "/proc";
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    try {
      const raw = execFileSync("/usr/bin/pgrep", ["-f", pattern], { encoding: "utf8" });
      for (const ln of raw.split(/\r?\n/)) {
        const t = ln.trim();
        if (/^\d+$/.test(t)) out.push(parseInt(t, 10));
      }
    } catch {
      /* 无匹配或无权限 */
    }
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmd = fs.readFileSync(path.join(dir, name, "cmdline")).toString("utf8");
      if (cmd.includes(pattern)) out.push(parseInt(name, 10));
    } catch {
      continue;
    }
  }
  return out;
}

function parsePsTimeToSeconds(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  // macOS/POSIX ps time 格式: [dd-]hh:mm:ss.xx 或 mm:ss.xx
  let days = 0;
  let rest = s;
  if (rest.includes("-")) {
    const [dStr, rStr] = rest.split("-", 2);
    days = parseInt(dStr, 10) || 0;
    rest = rStr;
  }
  const parts = rest.split(":");
  let hours = 0;
  let mins = 0;
  let secs = 0;
  if (parts.length === 3) {
    hours = parseInt(parts[0], 10) || 0;
    mins = parseInt(parts[1], 10) || 0;
    secs = parseFloat(parts[2]) || 0;
  } else if (parts.length === 2) {
    mins = parseInt(parts[0], 10) || 0;
    secs = parseFloat(parts[1]) || 0;
  } else {
    return null;
  }
  return ((days * 24 + hours) * 60 + mins) * 60 + secs;
}

export function readProcessMetrics(
  pid: number, pgid?: number | null,
): { cpu_s: number | null; mem_bytes: number | null } {
  try {
    const raw = execFileSync("/bin/ps", ["-axo", "pid=,pgid=,time=,rss="], {
      encoding: "utf8",
    });
    let totalCpu = 0;
    let totalRssKb = 0;
    let matched = false;
    for (const line of raw.split(/\r?\n/)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 4) continue;
      const rowPid = parseInt(cols[0], 10);
      const rowPgid = parseInt(cols[1], 10);
      if (rowPid === pid || (pgid && rowPgid === pgid)) {
        const cpuS = parsePsTimeToSeconds(cols[2]);
        const rssKb = parseInt(cols[3], 10);
        if (cpuS !== null) totalCpu += cpuS;
        if (Number.isFinite(rssKb) && rssKb > 0) totalRssKb += rssKb;
        matched = true;
      }
    }
    if (matched) {
      return {
        cpu_s: Math.round(totalCpu * 100) / 100,
        mem_bytes: totalRssKb * 1024,
      };
    }
  } catch {
    /* fallback 单 pid */
    try {
      const raw = execFileSync("/bin/ps", ["-o", "time=,rss=", "-p", String(pid)], {
        encoding: "utf8",
      }).trim();
      const cols = raw.split(/\s+/);
      if (cols.length >= 2) {
        const cpuS = parsePsTimeToSeconds(cols[0]);
        const rssKb = parseInt(cols[1], 10);
        return {
          cpu_s: cpuS !== null ? Math.round(cpuS * 100) / 100 : null,
          mem_bytes: Number.isFinite(rssKb) ? rssKb * 1024 : null,
        };
      }
    } catch {
      /* 忽略 */
    }
  }
  return { cpu_s: null, mem_bytes: null };
}
