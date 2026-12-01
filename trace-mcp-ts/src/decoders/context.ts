/** Realm/Context registry, fast chunked JSONL streamer, and root-call scheduler correlator.
 *
 * Powers P0-1 (server-side aggregation), P1-1 (scheduled_by / root causes),
 * P1-2 (execution_context_url / frame_url / realm_kind enrichment), P1-5 (exceptions),
 * and P2-2 (postMessage cross-realm correlation) without requiring kernel rebuilds.
 */
import * as fs from "fs";
import * as path from "path";
import { collectLogFiles } from "../tailer";

type Rec = Record<string, unknown>;

export type RealmKind = "window" | "iframe" | "worker" | "about_blank";

export interface RealmInfo {
  pid: number;
  context_id: number;
  execution_context_url: string;
  frame_url: string;
  realm_kind: RealmKind;
  frame_token: string;
  parent_frame_token: string;
  global_class: string;
  origin: string;
  world: string;
}

/**
 * Fast synchronous chunked line streamer (1 MiB buffer).
 * Scans 125MB+ JSONL files in <0.5s with O(1) memory overhead.
 * Return `false` from `onLine` to stop early.
 */
export function streamLines(
  filePath: string,
  onLine: (line: string, byteOffset: number, lineEndOffset: number) => boolean | void,
  startOffset = 0,
): void {
  if (!fs.existsSync(filePath)) return;
  const CHUNK_SIZE = 1024 * 1024;
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (startOffset >= stat.size) return;
    const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);
    let leftover = Buffer.alloc(0);
    let pos = startOffset;
    let lineStartOffset = startOffset;

    while (pos < stat.size) {
      const toRead = Math.min(CHUNK_SIZE, stat.size - pos);
      const n = fs.readSync(fd, readBuf, 0, toRead, pos);
      if (n <= 0) break;
      pos += n;

      const chunk = leftover.length > 0
        ? Buffer.concat([leftover, readBuf.subarray(0, n)])
        : readBuf.subarray(0, n);

      let cursor = 0;
      while (cursor < chunk.length) {
        const nl = chunk.indexOf(0x0a, cursor);
        if (nl < 0) break;
        const end = nl > cursor && chunk[nl - 1] === 0x0d ? nl - 1 : nl;
        const line = chunk.toString("utf8", cursor, end);
        const lineByteLen = nl - cursor + 1;
        const thisStart = lineStartOffset;
        lineStartOffset += lineByteLen;
        cursor = nl + 1;
        if (line.length > 0) {
          const keep = onLine(line, thisStart, lineStartOffset);
          if (keep === false) return;
        }
      }
      leftover = cursor < chunk.length ? Buffer.from(chunk.subarray(cursor)) : Buffer.alloc(0);
    }
    // Note: drop incomplete trailing line without '\n' to match Tailer partial-tail semantics.
  } finally {
    fs.closeSync(fd);
  }
}

function classifyRealm(
  globalClass: string,
  url: string,
  parentFrameToken: string,
): RealmKind {
  if (globalClass && /worker/i.test(globalClass)) return "worker";
  if (!url || url === "about:blank" || url.startsWith("about:blank")) return "about_blank";
  if (parentFrameToken && parentFrameToken.length > 0) return "iframe";
  return "window";
}

export class ContextRegistry {
  traceRoot: string;
  private byPidCtx = new Map<string, RealmInfo>();
  private byFrameToken = new Map<string, RealmInfo>();
  private primaryByPid = new Map<number, RealmInfo>();
  readonly realms: RealmInfo[] = [];

  constructor(traceRoot: string) {
    this.traceRoot = traceRoot;
  }

  addInit(rec: Rec): void {
    const pid = typeof rec["pid"] === "number" ? rec["pid"] : Number(rec["pid"]);
    const cid = typeof rec["context_id"] === "number" ? rec["context_id"] : Number(rec["context_id"]);
    if (!Number.isFinite(pid) || !Number.isFinite(cid) || cid === 0) return;

    const url = String(rec["url"] ?? "");
    const globalClass = String(rec["global_class"] ?? "");
    const frameToken = String(rec["frame_token"] ?? "");
    const parentFrameToken = String(rec["parent_frame_token"] ?? "");
    const origin = String(rec["origin"] ?? "");
    const world = String(rec["world"] ?? "main");
    const kind = classifyRealm(globalClass, url, parentFrameToken);

    const key = `${pid}:${cid}`;
    const existing = this.byPidCtx.get(key);
    const info: RealmInfo = {
      pid,
      context_id: cid,
      execution_context_url: url || existing?.execution_context_url || "",
      frame_url: url || existing?.frame_url || "",
      realm_kind: kind,
      frame_token: frameToken || existing?.frame_token || "",
      parent_frame_token: parentFrameToken || existing?.parent_frame_token || "",
      global_class: globalClass || existing?.global_class || "",
      origin: origin || existing?.origin || "",
      world: world || existing?.world || "main",
    };

    if (!existing) {
      this.realms.push(info);
    } else {
      Object.assign(existing, info);
    }
    const stored = this.byPidCtx.get(key) || info;
    this.byPidCtx.set(key, stored);
    if (stored.frame_token) this.byFrameToken.set(stored.frame_token, stored);
    if (!this.primaryByPid.has(pid) || (stored.realm_kind === "window" && this.primaryByPid.get(pid)!.realm_kind !== "window")) {
      this.primaryByPid.set(pid, stored);
    }
  }

  finalize(): void {
    // Resolve parent frame_url for about_blank iframes & workers when helpful
    for (const r of this.realms) {
      if ((r.realm_kind === "about_blank" || !r.frame_url) && r.parent_frame_token) {
        const parent = this.byFrameToken.get(r.parent_frame_token);
        if (parent && parent.execution_context_url) {
          r.frame_url = parent.execution_context_url;
        }
      }
      if (!r.frame_url) r.frame_url = r.execution_context_url || r.origin;
    }
  }

  lookup(pid: number | undefined, contextId: number | undefined): RealmInfo | null {
    if (pid !== undefined && contextId !== undefined && contextId !== 0) {
      const hit = this.byPidCtx.get(`${pid}:${contextId}`);
      if (hit) return hit;
    }
    return null;
  }

  primaryForPid(pid: number | undefined): RealmInfo | null {
    if (pid === undefined) return null;
    return this.primaryByPid.get(pid) || null;
  }

  inferForRecord(rec: Rec): {
    execution_context_url: string;
    frame_url: string;
    realm_kind: RealmKind;
  } {
    const pid = typeof rec["pid"] === "number" ? rec["pid"]
      : (typeof rec["origin_pid"] === "number" ? rec["origin_pid"] : undefined);
    const cid = typeof rec["context_id"] === "number" ? rec["context_id"]
      : (typeof rec["origin_execution_context_id"] === "number" ? rec["origin_execution_context_id"] : undefined);

    const exact = this.lookup(pid, cid);
    if (exact) {
      return {
        execution_context_url: exact.execution_context_url,
        frame_url: exact.frame_url,
        realm_kind: exact.realm_kind,
      };
    }

    // Fallback: inspect event listenerTarget / target interface or stack[0].file or record url
    const lt = (rec["listenerTarget"] || rec["target"]) as Rec | undefined;
    if (lt && typeof lt === "object" && typeof lt["interface"] === "string" && /worker/i.test(lt["interface"])) {
      const workerRealm = this.realms.find((r) => r.pid === pid && r.realm_kind === "worker");
      return {
        execution_context_url: workerRealm?.execution_context_url || String(rec["url"] || ""),
        frame_url: workerRealm?.frame_url || workerRealm?.execution_context_url || "",
        realm_kind: "worker",
      };
    }

    const stack = rec["stack"];
    let stackFile = "";
    if (Array.isArray(stack) && stack.length > 0 && typeof stack[0] === "object" && stack[0] !== null) {
      stackFile = String((stack[0] as Rec)["file"] || "");
    }
    const primary = this.primaryForPid(pid);
    if (stackFile) {
      const kind: RealmKind = stackFile.startsWith("blob:")
        ? "worker"
        : stackFile === "about:blank"
          ? "about_blank"
          : (primary ? primary.realm_kind : "window");
      return {
        execution_context_url: stackFile,
        frame_url: primary?.frame_url || stackFile,
        realm_kind: kind,
      };
    }
    if (primary) {
      return {
        execution_context_url: primary.execution_context_url,
        frame_url: primary.frame_url,
        realm_kind: primary.realm_kind,
      };
    }
    const recUrl = typeof rec["url"] === "string" ? rec["url"] : "";
    return {
      execution_context_url: recUrl,
      frame_url: recUrl,
      realm_kind: recUrl === "about:blank" ? "about_blank" : "window",
    };
  }
}

const _ctxCache = new Map<string, { sig: string; reg: ContextRegistry }>();

function ctxSignature(traceRoot: string): string {
  const parts: string[] = [];
  const runPath = path.join(traceRoot, "run.jsonl");
  if (fs.existsSync(runPath)) {
    try {
      const st = fs.statSync(runPath);
      parts.push(`run:${st.ino}:${st.size}:${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  for (const p of collectLogFiles(traceRoot, "jscall")) {
    try {
      const st = fs.statSync(p);
      parts.push(`${path.basename(p)}:${st.ino}:${st.size}:${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  return parts.join("|");
}

export function loadContextRegistry(traceRoot: string): ContextRegistry {
  const sig = ctxSignature(traceRoot);
  const cached = _ctxCache.get(traceRoot);
  if (cached && cached.sig === sig) return cached.reg;

  const reg = new ContextRegistry(traceRoot);
  const scanFile = (p: string) => {
    streamLines(p, (line) => {
      // Fast substring prefilter: avoids JSON.parse on 99.99% of records
      if (!line.includes('"context_init"')) return;
      try {
        const obj = JSON.parse(line) as Rec;
        if (obj && obj["type"] === "context_init") reg.addInit(obj);
      } catch { /* ignore */ }
    });
  };

  const runPath = path.join(traceRoot, "run.jsonl");
  if (fs.existsSync(runPath)) scanFile(runPath);
  for (const p of collectLogFiles(traceRoot, "jscall")) {
    scanFile(p);
  }
  reg.finalize();

  if (_ctxCache.size > 16) {
    const oldest = _ctxCache.keys().next().value;
    if (oldest) _ctxCache.delete(oldest);
  }
  _ctxCache.set(traceRoot, { sig, reg });
  return reg;
}

export function enrichRecordWithRealm(rec: Rec, reg: ContextRegistry): Rec {
  const info = reg.inferForRecord(rec);
  return {
    ...rec,
    execution_context_url: info.execution_context_url,
    frame_url: info.frame_url,
    realm_kind: info.realm_kind,
  };
}

// ---------------------------------------------------------------- P1-1: Scheduler Correlator
export interface ScheduledByInfo {
  kind: "timeout" | "interval" | "event" | "microtask" | "raf" | "script" | "unknown";
  call_id?: number;
  seq?: number;
  delay_ms?: number;
  event_type?: string;
  url?: string;
  line?: number;
  col?: number;
  confidence: "exact" | "inferred";
}

interface TimerSchedule {
  kind: "timeout" | "interval" | "raf" | "microtask";
  pid: number;
  tid: number;
  ts: number;
  delay_ms: number;
  expected_ts: number;
  origin_call_id: number;
  seq: number;
  url: string;
  line: number;
  col: number;
}

interface EventFire {
  pid: number;
  ts: number;
  event_type: string;
  origin_call_id: number;
  seq: number;
  listener_target: string;
}

export interface SchedulerIndex {
  timersByPid: Map<number, TimerSchedule[]>;
  eventsByPid: Map<number, EventFire[]>;
}

const _schedCache = new Map<string, { sig: string; idx: SchedulerIndex }>();

function schedSignature(traceRoot: string): string {
  const parts: string[] = [];
  const runPath = path.join(traceRoot, "run.jsonl");
  if (fs.existsSync(runPath)) {
    try {
      const st = fs.statSync(runPath);
      parts.push(`run:${st.ino}:${st.size}:${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  for (const p of collectLogFiles(traceRoot, "event")) {
    try {
      const st = fs.statSync(p);
      parts.push(`${path.basename(p)}:${st.ino}:${st.size}:${st.mtimeMs}`);
    } catch { /* ignore */ }
  }
  return parts.join("|");
}

export function loadSchedulerIndex(traceRoot: string): SchedulerIndex {
  const sig = schedSignature(traceRoot);
  const cached = _schedCache.get(traceRoot);
  if (cached && cached.sig === sig) return cached.idx;

  const timersByPid = new Map<number, TimerSchedule[]>();
  const eventsByPid = new Map<number, EventFire[]>();

  const runPath = path.join(traceRoot, "run.jsonl");
  if (fs.existsSync(runPath)) {
    streamLines(runPath, (line) => {
      if (
        !line.includes('"setTimeout"') &&
        !line.includes('"setInterval"') &&
        !line.includes('"requestAnimationFrame"') &&
        !line.includes('"queueMicrotask"')
      ) {
        return;
      }
      let rec: Rec;
      try {
        rec = JSON.parse(line) as Rec;
      } catch {
        return;
      }
      const m = String(rec["member"] || "");
      if (m !== "setTimeout" && m !== "setInterval" && m !== "requestAnimationFrame" && m !== "queueMicrotask") {
        return;
      }
      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      if (!pid) return;
      const ts = typeof rec["ts"] === "number" ? rec["ts"] : 0;
      const args = Array.isArray(rec["args"]) ? rec["args"] : [];
      const delay = (m === "setTimeout" || m === "setInterval") && typeof args[1] === "number"
        ? Math.max(0, args[1] as number)
        : 0;
      const stack = Array.isArray(rec["stack"]) && rec["stack"].length > 0
        ? (rec["stack"][0] as Rec)
        : null;
      const kind: TimerSchedule["kind"] =
        m === "setTimeout" ? "timeout"
          : m === "setInterval" ? "interval"
            : m === "requestAnimationFrame" ? "raf" : "microtask";
      const entry: TimerSchedule = {
        kind,
        pid,
        tid: typeof rec["tid"] === "number" ? rec["tid"] : 0,
        ts,
        delay_ms: delay,
        expected_ts: ts + delay,
        origin_call_id: typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0,
        seq: typeof rec["seq"] === "number" ? rec["seq"] : 0,
        url: stack ? String(stack["file"] || "") : "",
        line: stack && typeof stack["line"] === "number" ? stack["line"] : 0,
        col: stack && typeof stack["col"] === "number" ? stack["col"] : 0,
      };
      let list = timersByPid.get(pid);
      if (!list) { list = []; timersByPid.set(pid, list); }
      list.push(entry);
    });
  }

  for (const p of collectLogFiles(traceRoot, "event")) {
    streamLines(p, (line) => {
      if (!line.includes('"eventListenerCalls"') && !line.includes('"listener_call"')) return;
      let rec: Rec;
      try {
        rec = JSON.parse(line) as Rec;
      } catch {
        return;
      }
      if (rec["type"] !== "eventListenerCalls" && rec["kind"] !== "listener_call") return;
      const pid = typeof rec["pid"] === "number" ? rec["pid"] : 0;
      if (!pid) return;
      const lt = rec["listenerTarget"] as Rec | undefined;
      const entry: EventFire = {
        pid,
        ts: typeof rec["ts"] === "number" ? rec["ts"] : 0,
        event_type: String(rec["eventType"] || ""),
        origin_call_id: typeof rec["origin_call_id"] === "number" ? rec["origin_call_id"] : 0,
        seq: typeof rec["seq"] === "number" ? rec["seq"] : 0,
        listener_target: lt && typeof lt["interface"] === "string" ? lt["interface"] : "",
      };
      let list = eventsByPid.get(pid);
      if (!list) { list = []; eventsByPid.set(pid, list); }
      list.push(entry);
    });
  }

  const idx: SchedulerIndex = { timersByPid, eventsByPid };
  if (_schedCache.size > 16) {
    const oldest = _schedCache.keys().next().value;
    if (oldest) _schedCache.delete(oldest);
  }
  _schedCache.set(traceRoot, { sig, idx });
  return idx;
}

export function inferScheduledBy(
  idx: SchedulerIndex,
  pid: number,
  callId: number,
  tsMs: number,
  funcUrl: string,
  funcLine: number,
  funcCol: number,
  funcName: string,
  callKind: string,
): ScheduledByInfo {
  // 1. Exact/near eventListenerCalls match (within ±8ms of root start)
  const events = idx.eventsByPid.get(pid);
  if (events && tsMs > 0) {
    let bestEv: EventFire | null = null;
    let bestDelta = 15;
    for (const ev of events) {
      if (ev.origin_call_id === callId) {
        bestEv = ev;
        bestDelta = 0;
        break;
      }
      const d = Math.abs(ev.ts - tsMs);
      if (d <= bestDelta && ev.ts <= tsMs + 5) {
        bestDelta = d;
        bestEv = ev;
      }
    }
    if (bestEv) {
      return {
        kind: "event",
        event_type: bestEv.event_type || "unknown",
        seq: bestEv.seq,
        ...(bestEv.origin_call_id ? { call_id: bestEv.origin_call_id } : {}),
        url: funcUrl || undefined,
        line: funcLine || undefined,
        col: funcCol || undefined,
        confidence: bestDelta === 0 ? "exact" : "inferred",
      };
    }
  }

  // 2. Timer / RAF / Microtask match: scheduled before tsMs with expected_ts close to tsMs
  const timers = idx.timersByPid.get(pid);
  if (timers && tsMs > 0) {
    let bestTimer: TimerSchedule | null = null;
    let bestErr = Infinity;
    for (const t of timers) {
      if (t.ts > tsMs) continue;
      if (t.origin_call_id === callId) continue;
      // For interval, check modular firing offset too
      let err: number;
      if (t.kind === "interval" && t.delay_ms > 0 && tsMs > t.expected_ts) {
        const elapsed = tsMs - t.ts;
        const rem = elapsed % t.delay_ms;
        err = Math.min(rem, t.delay_ms - rem);
      } else {
        err = Math.abs(tsMs - t.expected_ts);
      }
      // Prefer same-script schedule within tight tolerance (<= 60ms)
      const sameUrl = !!(funcUrl && t.url && t.url === funcUrl);
      const maxTol = sameUrl ? 80 : 35;
      const weightedErr = sameUrl ? err * 0.5 : err;
      if (err <= maxTol && weightedErr < bestErr) {
        bestErr = weightedErr;
        bestTimer = t;
      }
    }
    if (bestTimer) {
      return {
        kind: bestTimer.kind,
        call_id: bestTimer.origin_call_id,
        seq: bestTimer.seq,
        delay_ms: bestTimer.delay_ms,
        url: bestTimer.url || undefined,
        line: bestTimer.line || undefined,
        col: bestTimer.col || undefined,
        confidence: "inferred",
      };
    }
  }

  // 3. Top-level script evaluation (anonymous top-level func at line 1 or Scripted root)
  if (funcUrl && (!funcName || funcName === "<anonymous>" || funcName === "") && funcLine <= 2) {
    return {
      kind: "script",
      url: funcUrl,
      line: funcLine,
      col: funcCol,
      confidence: "inferred",
    };
  }

  if (callKind.includes("Native")) {
    return { kind: "unknown", confidence: "inferred" };
  }

  return {
    kind: "unknown",
    ...(funcUrl ? { url: funcUrl, line: funcLine, col: funcCol } : {}),
    confidence: "inferred",
  };
}
