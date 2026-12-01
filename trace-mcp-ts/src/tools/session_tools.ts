/** 会话类 tools（设计文档 §4.4）：list_sessions/get_session_status/wait_for/
 * cleanup_session —— Python 版 1:1 移植。 */
import * as fs from "fs";
import * as path from "path";
import * as chromeMod from "../chrome";
import * as hp from "../decoders/httpacket";
import {
  STATE_ARCHIVED, STATE_CRASHED, STATE_RUNNING,
} from "../session";
import type { Session, SessionManager } from "../session";
import { Tailer, collectLogFiles, globSync } from "../tailer";
import { ToolError, makeResult, tool, clampLimit, decodeCursor, encodeCursor } from "./common";
import { getMgr, sessionOf, dropCdp, cdpFor } from "./control";

type Args = Record<string, any>;
type Rec = Record<string, unknown>;

function sleepSync(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

tool(
  "list_sessions",
  "List the session registry (state, trace_root, chrome_pid, profile, url_history).",
  { type: "object", properties: {} },
)(function listSessions(this: void, args: Args, mgr?: any): Rec {
  const m = mgr || getMgr();
  return makeResult({ sessions: m.listSessions() });
});

tool(
  "get_session_status",
  "Full session status: chrome alive, gate state, per-log file sizes/line " +
  "counts/last-write time, disk usage, crash marker.",
  {
    type: "object",
    properties: { session_id: { type: "string" } },
  },
)(function getSessionStatus(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const alive = !!(s.chrome_pgid && chromeMod.groupAlive(s.chrome_pgid));
  const logs: Rec[] = [];
  for (const mod of ["domtrace", "jscall", "cookie", "storage", "event", "wasm", "entropy"]) {
    const paths = mod === "domtrace"
      ? [path.join(s.trace_root, "run.jsonl")]
      : collectLogFiles(s.trace_root, mod);
    for (const p of paths) {
      if (!fs.existsSync(p)) continue;
      try {
        const st = fs.statSync(p);
        let lines = 0;
        const fd = fs.openSync(p, "r");
        try {
          const chunk = Buffer.alloc(1 << 16);
          let lastNl = true;
          while (true) {
            const r = fs.readSync(fd, chunk, 0, chunk.length, null);
            if (r === 0) break;
            for (let i = 0; i < r; i++) {
              if (chunk[i] === 0x0a) { lines++; lastNl = true; } else { lastNl = false; }
            }
          }
          if (!lastNl) lines++;
        } finally {
          fs.closeSync(fd);
        }
        logs.push({ log: mod, path: p, bytes: st.size, lines, last_write: st.mtimeMs });
      } catch {
        continue;
      }
    }
  }
  // jscall 附带 bin/dict；script_*.js 与 eval_*.js 按组汇总避免数千条源码附件刷屏
  const jscallDir = path.join(s.trace_root, "jscall");
  let scriptCount = 0;
  let scriptBytes = 0;
  let evalCount = 0;
  let evalBytes = 0;
  for (const p of globSync(jscallDir + "/*").sort()) {
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    const base = path.basename(p);
    if (base.startsWith("script_") && base.endsWith(".js")) {
      scriptCount += 1;
      scriptBytes += st.size;
    } else if (base.startsWith("eval_") && base.endsWith(".js")) {
      evalCount += 1;
      evalBytes += st.size;
    } else if (base.endsWith(".bin") || base.endsWith(".dict.jsonl")) {
      logs.push({ log: "jscall", path: p, bytes: st.size, last_write: st.mtimeMs });
    }
  }
  let disk = 0;
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const fn of names) {
      if (fn === "profile") continue;
      const p = path.join(dir, fn);
      try {
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p);
        else disk += st.size;
      } catch {
        /* 忽略 */
      }
    }
  };
  walk(s.trace_root);
  let gateOpen: boolean | null = null;
  if (s.gate_path) gateOpen = fs.existsSync(s.gate_path);
  return makeResult({
    session_id: s.session_id,
    state: s.state,
    chrome_alive: alive,
    chrome_pid: s.chrome_pid,
    gate_open: s.gate_path ? gateOpen : s.gate_open,
    gate_session: s.gate_session,
    gate_path: s.gate_path,
    logs,
    source_files: {
      script_count: scriptCount,
      script_bytes: scriptBytes,
      eval_count: evalCount,
      eval_bytes: evalBytes,
      total_count: scriptCount + evalCount,
      total_bytes: scriptBytes + evalBytes,
    },
    disk_bytes: disk,
    crashed: s.state === STATE_CRASHED,
    last_error: s.last_error,
    trace_root: s.trace_root,
  });
});

tool(
  "wait_for",
  "Polling primitive (200ms tick): wait until condition(s) hold — records of " +
  "a type >= 1, total_flow_count / new_flow_count (reads URLLoader http_packet " +
  "index directly when present, CDP fallback otherwise), trace_idle_ms, or chrome_exit. " +
  "Echoes satisfied_conditions and initial/total/new flow counts clearly.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      condition: {
        type: "object",
        properties: {
          chrome_exit: { type: "boolean" },
          new_records_of_type: { type: "string" },
          total_flow_count: { type: "integer", description: "wait until total HTTP flows in session >= N" },
          new_flow_count: { type: "integer", description: "wait until newly captured HTTP flows since wait_for start >= N" },
          min_flow_count: { type: "integer", description: "alias for total_flow_count (kept for compatibility)" },
          trace_idle_ms: { type: "integer", description: "wait until all trace files stop growing for >= N ms" },
          call_count_ge: { type: "integer", description: "wait until new JS calls since wait_for start >= N" },
        },
      },
      match_mode: {
        type: "string",
        enum: ["any", "all"],
        default: "any",
        description: "'any' (default) returns when any condition is met; 'all' waits until every specified condition is satisfied",
      },
      timeout_ms: { type: "integer", default: 15000 },
    },
  },
)(async function waitFor(this: void, args: Args, mgr?: any): Promise<Rec> {
  const s = sessionOf(args, mgr || getMgr());
  const cond = args["condition"] || {};
  const matchMode: "any" | "all" = args["match_mode"] === "all" ? "all" : "any";
  const timeoutMs = args["timeout_ms"] !== undefined ? args["timeout_ms"] : 15000;
  const t0 = Date.now();
  const deadline = t0 + timeoutMs;

  const typeTarget = cond["new_records_of_type"];
  const callTarget = cond["call_count_ge"];
  const totalFlowTarget = cond["total_flow_count"] !== undefined
    ? cond["total_flow_count"]
    : cond["min_flow_count"];
  const newFlowTarget = cond["new_flow_count"];
  const wantExit = cond["chrome_exit"];
  const idleMs = cond["trace_idle_ms"];

  const readFlowCount = (): { count: number | null; source: "urlloader" | "cdp" | "none" } => {
    if (hp.hasHttpPacket(s.trace_root)) {
      return { count: hp.readIndex(s.trace_root).length, source: "urlloader" };
    }
    try {
      const cli = cdpFor(s);
      return { count: cli.flowsSnapshot().length, source: "cdp" };
    } catch {
      return { count: null, source: "none" };
    }
  };

  const initFlow = readFlowCount();
  const initialFlowCount = initFlow.count ?? 0;

  // 持久增量游标：条件均为"从此刻起新增"语义；Tailer 常驻，readLines 只吐增量
  const tailers = new Map<string, Tailer>();
  let lastSizes = new Map<string, number>();
  let lastChange = Date.now();

  const scan = (): Rec => {
    const counts: Rec = {};
    let calls = 0;
    for (const mod of ["domtrace", "jscall", "cookie", "storage", "event", "wasm", "entropy"]) {
      const paths = mod === "domtrace"
        ? [path.join(s.trace_root, "run.jsonl")]
        : collectLogFiles(s.trace_root, mod);
      for (const p of paths) {
        if (!fs.existsSync(p)) continue;
        let t = tailers.get(p);
        if (t === undefined) {
          t = new Tailer(p);
          tailers.set(p, t);
        }
        for (const jr of t.readRecords()) {
          const rec = jr.record;
          if (rec === null) continue;
          const tt = rec["type"] ?? rec["source"];
          if (tt) counts[String(tt)] = ((counts[String(tt)] as number) || 0) + 1;
          if (mod === "jscall" && tt === "call") calls += 1;
        }
      }
    }
    const sizes = new Map<string, number>();
    const walk = (dir: string) => {
      let names: string[];
      try {
        names = fs.readdirSync(dir);
      } catch {
        return;
      }
      for (const fn of names) {
        if (fn === "profile") continue;
        const p = path.join(dir, fn);
        let st: fs.Stats;
        try {
          st = fs.statSync(p);
        } catch {
          continue;
        }
        if (st.isDirectory()) walk(p);
        else if (fn.endsWith(".jsonl") || fn.endsWith(".bin")) {
          sizes.set(p, st.size);
        }
      }
    };
    walk(s.trace_root);
    if (!mapEq(sizes, lastSizes)) {
      lastSizes = sizes;
      lastChange = Date.now();
    }
    return {
      new_counts: counts,
      new_calls: calls,
      idle_ms: Date.now() - lastChange,
    };
  };

  let snapshot: Rec = {};
  let met = false;
  let satisfiedConditions: string[] = [];
  let curTotalFlows: number | null = initFlow.count;
  let curNewFlows: number | null = initFlow.count !== null ? 0 : null;
  let flowSource: string = initFlow.source;

  const specifiedCount = [
    typeTarget !== undefined,
    callTarget !== undefined,
    totalFlowTarget !== undefined,
    newFlowTarget !== undefined,
    idleMs !== undefined,
    !!wantExit,
  ].filter(Boolean).length;

  while (true) {
    snapshot = scan() as Rec;
    const newCounts = snapshot["new_counts"] as Rec;
    const sat: string[] = [];

    if (typeTarget !== undefined && ((newCounts[typeTarget] as number) || 0) >= 1) {
      sat.push(`new_records_of_type:${typeTarget}`);
    }
    if (callTarget !== undefined && (snapshot["new_calls"] as number) >= callTarget) {
      sat.push(`call_count_ge:${callTarget}`);
    }
    if (totalFlowTarget !== undefined || newFlowTarget !== undefined || hp.hasHttpPacket(s.trace_root)) {
      const fl = readFlowCount();
      curTotalFlows = fl.count;
      flowSource = fl.source;
      curNewFlows = fl.count !== null ? Math.max(0, fl.count - initialFlowCount) : null;
      if (totalFlowTarget !== undefined && curTotalFlows !== null && curTotalFlows >= totalFlowTarget) {
        sat.push(cond["total_flow_count"] !== undefined
          ? `total_flow_count:${curTotalFlows}>=${totalFlowTarget}`
          : `min_flow_count:${curTotalFlows}>=${totalFlowTarget}`);
      }
      if (newFlowTarget !== undefined && curNewFlows !== null && curNewFlows >= newFlowTarget) {
        sat.push(`new_flow_count:${curNewFlows}>=${newFlowTarget}`);
      }
    }
    if (idleMs !== undefined && (snapshot["idle_ms"] as number) >= idleMs) {
      sat.push(`trace_idle_ms:${snapshot["idle_ms"]}>=${idleMs}`);
    }
    if (wantExit && !(s.chrome_pgid && chromeMod.groupAlive(s.chrome_pgid))) {
      snapshot["chrome_exit"] = true;
      sat.push("chrome_exit");
    }

    satisfiedConditions = sat;
    if (specifiedCount > 0) {
      met = matchMode === "all" ? sat.length >= specifiedCount : sat.length > 0;
    }
    if (met || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  if (wantExit && !(s.chrome_pgid && chromeMod.groupAlive(s.chrome_pgid)) &&
      s.state === STATE_RUNNING) {
    getMgr().setState(s, STATE_CRASHED);
  }

  const elapsedMs = Date.now() - t0;
  const snapOut: Rec = {
    new_counts: snapshot["new_counts"] || {},
    new_calls: snapshot["new_calls"] || 0,
    idle_ms: snapshot["idle_ms"] || 0,
    chrome_exit: snapshot["chrome_exit"] !== undefined ? snapshot["chrome_exit"] : null,
    initial_flow_count: initialFlowCount,
    total_flow_count: curTotalFlows,
    new_flow_count: curNewFlows,
    flow_count: curTotalFlows,
    flow_source: flowSource,
  };
  return makeResult({
    session_id: s.session_id,
    met,
    match_mode: matchMode,
    satisfied_conditions: satisfiedConditions,
    elapsed_ms: elapsedMs,
    snapshot: snapOut,
    timeout_ms: timeoutMs,
  });
});

function mapEq(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

tool(
  "cleanup_session",
  "Kill the whole process group (incl. orphan renderer/network-service), " +
  "remove profile dir, optionally remove trace_root. Returns killed pids + " +
  "removed paths + freed bytes.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      keep_trace: { type: "boolean", default: true },
      purge_profile: { type: "boolean", default: true },
    },
  },
)(function cleanupSession(this: void, args: Args, mgr?: any): Rec {
  const m = mgr || getMgr();
  const s = sessionOf(args, m);
  dropCdp(s);
  const killed: number[] = [];
  if (s.chrome_pgid && chromeMod.groupAlive(s.chrome_pgid)) {
    chromeMod.killGroup(s.chrome_pgid, 1000);
    killed.push(s.chrome_pgid);
  }
  // 孤儿进程（MCP server 崩溃重启场景）：扫 /proc 找 trace_root 关联进程
  if (killed.length === 0 && s.chrome_pid) {
    for (const pid of chromeMod.pgrepF(String(s.chrome_pid).slice(0, 0) + s.trace_root)) {
      try {
        process.kill(pid, "SIGKILL");
        killed.push(pid);
      } catch {
        /* 已退 */
      }
    }
  }

  const removed: string[] = [];
  let freed = 0;

  const rmPath = (p: string): void => {
    try {
      const st = fs.lstatSync(p);
      if (st.isFile() || st.isSymbolicLink()) {
        freed += st.size;
        fs.unlinkSync(p);
        removed.push(p);
      } else if (st.isDirectory()) {
        const walk = (dir: string) => {
          let names: string[];
          try {
            names = fs.readdirSync(dir);
          } catch {
            return;
          }
          for (const fn of names) {
            try {
              freed += fs.statSync(path.join(dir, fn)).size;
            } catch {
              /* 忽略 */
            }
          }
        };
        walk(p);
        fs.rmSync(p, { recursive: true, force: true });
        removed.push(p);
      }
    } catch {
      /* 忽略 */
    }
  };

  const purgeProfile = args["purge_profile"] !== undefined ? !!args["purge_profile"] : true;
  const keepTrace = args["keep_trace"] !== undefined ? !!args["keep_trace"] : true;
  const profileDir = path.join(s.trace_root, "profile");
  if (purgeProfile && fs.existsSync(profileDir) && fs.statSync(profileDir).isDirectory()) {
    rmPath(profileDir);
  }
  if (!keepTrace) {
    rmPath(s.trace_root);
    m.setState(s, STATE_ARCHIVED);
  } else {
    m.setState(s, "stopped");
  }
  return makeResult({
    session_id: s.session_id,
    killed_pids: killed,
    removed_paths: removed,
    freed_bytes: freed,
  });
});
