/** 控制类 tools（设计文档 §4.1）：browser_start/stop/navigate、eval_js、
 * set_trace_config、browser_status。—— Python 版 1:1 移植。
 */
import * as fs from "fs";
import * as path from "path";
import * as chromeMod from "../chrome";
import * as profiles from "../profiles";
import { CdpClient, CdpError } from "../cdp";
import {
  Session, SessionManager, UnknownSessionError, currentMcpSessionId,
  STATE_CRASHED, STATE_LAUNCHING, STATE_RUNNING, STATE_STOPPED,
} from "../session";
import { ToolError, makeResult, tool } from "./common";

type Args = Record<string, any>;

// browser_start 时已存在的运行中会话数上限提示（并发多 session 支持，但提醒）

export const CDPClients = new Map<string, CdpClient>();

let _MGR: SessionManager | null = null;

export function bind(mgr: SessionManager): void {
  _MGR = mgr;
}

export function getMgr(): SessionManager {
  if (_MGR === null) {
    throw new ToolError("SessionManager not bound");
  }
  return _MGR;
}

export function sessionOf(args: Args, mgr?: SessionManager | null): Session {
  const m = mgr || getMgr();
  try {
    return m.get(args["session_id"]);
  } catch (e) {
    if (e instanceof UnknownSessionError || /unknown session_id|no sessions/.test(String((e as Error).message))) {
      throw new ToolError((e as Error).message);
    }
    throw e;
  }
}

function attachCdp(
  mgr: SessionManager, s: Session, cdpFactory?: () => CdpClient,
): CdpClient {
  if (!CDPClients.has(s.session_id)) {
    const factory = cdpFactory || (() => new CdpClient(s.devtools_ws!));
    try {
      CDPClients.set(s.session_id, factory());
    } catch (e) {
      throw new ToolError(`CDP connect failed: ${(e as Error).message}`);
    }
  }
  return CDPClients.get(s.session_id)!;
}

export function cdpFor(s: Session): CdpClient {
  if (!CDPClients.has(s.session_id) && s.devtools_ws) {
    attachCdp(getMgr(), s);
  }
  const cli = CDPClients.get(s.session_id);
  if (cli === undefined) {
    throw new ToolError("session has no devtools endpoint (crashed or not started)");
  }
  return cli;
}

export function dropCdp(s: Session): void {
  const cli = CDPClients.get(s.session_id);
  if (cli) {
    try {
      cli.close();
    } catch {
      /* 忽略 */
    }
  }
  CDPClients.delete(s.session_id);
}

tool(
  "browser_start",
  "Start TraceChrome with full kernel-level tracing enabled by default (trace_profile='full', " +
  "headed window headless=false, isolated profile, non-zero remote-debugging port, logs under ~/Downloads/TraceChromeLog). " +
  "Returns session_id + trace_root + devtools_ws.",
  {
    type: "object",
    properties: {
      url: { type: "string", description: "initial URL (optional; defaults to about:blank so browser_navigate(preload_script) can run cleanly)" },
      trace_profile: {
        default: "full",
        description:
          "profile name (minimal|dom|jscall|jscall-opcode|wasm|network|full|algo; default 'full') " +
          "or explicit MOZ_DOM_* env map. Gear overview: " +
          "'full' (DEFAULT, recommended)=ALL channels enabled cleanly with async jscall writer & 320-call hot-loop folding " +
          "(DOM + 60+ host value objects + blobs/ binary dumps + Promise .then() async lineage + JS call tree/dict/sources + " +
          "URLLoader 16MB auto-decompressed HTTP + WebSocket + Wasm dump/insn/call + Wasm pre/post memory snapshots + " +
          "codec anchors JSON.stringify/parse/encodeURIComponent + entropy + caught exception_throw + Reflect/Intl/iterator + unfiltered high-freq APIs); " +
          "'algo'=full + V8 Ignition operand-valued operators (BitwiseXor/And/Or/Shift/Add/Sub/Mul/Mod/BigInt/Math.imul), " +
          "S-Box table lookups (GetKeyedProperty/SetKeyedProperty), VM switch dispatch tagging (SwitchOnSmiNoFeedback), " +
          "codec/TypedArray/DataView/atob/btoa/TextEncoder/TextDecoder anchors, net_sink/cookie_sink flushes (default 100k per-thread ring MOZ_DOM_ALGO_RING=100000; 0=streaming), " +
          "AND automatic --js-flags=--no-sparkplug --no-maglev --no-turbofan (pair with slice_algo_trace); " +
          "'network'=jscall+HTTP+WebSocket; 'wasm'=jscall+Wasm; 'jscall'=dom+JS call tree/dict/sources; " +
          "'dom'=DOM+event+storage+cookie; 'minimal'=DOM get/set only; " +
          "'jscall-opcode'=jscall+per-bytecode trace (auto-disables JIT; huge output).",
        oneOf: [
          {
            type: "string",
            enum: ["minimal", "dom", "jscall", "jscall-opcode", "wasm", "network", "full", "algo"],
          },
          { type: "object" },
        ],
      },
      headless: {
        type: "boolean",
        default: false,
        description:
          "false (default, recommended) opens a real visible browser window with hardware GPU and without --headless (navigator.webdriver === false), required for Turnstile/WebGPU/3D fingerprint targets; " +
          "set true ONLY for special headless/CI scenarios (--headless --disable-gpu).",
      },
      extra_args: {
        type: "array",
        items: { type: "string" },
        description: "extra Chromium CLI flags appended at launch (note: --no-sandbox and --no-first-run are always injected).",
      },
      extra_env: {
        type: "object",
        description:
          "extra MOZ_DOM_* env overrides (whitelisted, startup-cached at chrome start; MOZ_DOM_TRACE_ASYNC='0' is injected for domtrace while MOZ_DOM_JSCALL_ASYNC='1' runs jscall writes asynchronously off the main thread by default). " +
          "Key tuning vars: " +
          "MOZ_DOM_JSCALL_ASYNC ('1' default = non-blocking double-buffered background writer drained at exit; '0' = sync), " +
          "MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT (per-function non-root call detail cap before folding into type:'call_aggregate'; default '320' keeps all root calls, DOM/network side effects, and Promise async chains intact without triggering anti-bot timing checks; avoid setting '0' globally on VM-heavy anti-bot pages—prefer MOZ_DOM_JSCALL_SAMPLE_EVERY or MOZ_DOM_JSCALL_SCRIPT_URL instead), " +
          "MOZ_DOM_JSCALL_SAMPLE_EVERY (record 1 full detail every N non-root calls and aggregate the rest; default '1'), " +
          "MOZ_DOM_JSCALL_QUEUE_MAX_BYTES (async writer high-water auto-degrade threshold to call_aggregate; default '33554432' = 32MB), " +
          "MOZ_DOM_JSCALL_MAX_RECORDS (per-process jscall record circuit breaker; default '2000000', '0' to disable), " +
          "MOZ_DOM_JSCALL_MAX_FILE_BYTES (per-process jscall file byte cap; default '536870912' = 512MB), " +
          "MOZ_DOM_TRACE_STACK_DEPTH (max JS stack frames captured on DOM records; default '16', range 0..64), " +
          "MOZ_DOM_TRACE_MAX_VALUE_BYTES (max UTF-8 bytes per serialized string/value in run.jsonl; default '16384', range 256..16777216; for MCP responses pass max_bytes_per_field=0 to disable truncation), " +
          "MOZ_DOM_TRACE_BLOB_MAX_BYTES (max bytes per binary buffer dumped to blobs/; default '4194304' = 4MB, '0' to disable), " +
          "MOZ_DOM_HTTP_PACKET_BODY_MAX_BYTES (max captured HTTP body bytes; default '16777216' = 16MB), " +
          "MOZ_DOM_HTTP_PACKET_CAPTURE_URL (CSV substring filter for HTTP body capture; empty = capture all), " +
          "MOZ_DOM_JSCALL_SCRIPT_URL (CSV substring filter for jscall script recording), " +
          "MOZ_DOM_JSCALL_OPCODE_TRACE ('1' to enable bytecode trace) & MOZ_DOM_JSCALL_OPCODE_URL (CSV URL filter or '*' for bytecode trace), " +
          "MOZ_DOM_TRACE_UNFILTER (CSV member names exempt from noise blacklist), " +
          "MOZ_DOM_TRACE_GATE (path to gate file for runtime open/close via set_trace_config), " +
          "MOZ_DOM_TRACE_SELFTEST ('1' to output instrumented_interfaces.json).",
      },
      timeout_s: { type: "integer", default: 60 },
    },
  },
)(async function browserStart(this: void, args: Args, mgr?: SessionManager): Promise<Record<string, any>> {
  const m = mgr || getMgr();
  const s = m.newSession();
  const mcpClientId = currentMcpSessionId();
  m.bindClientSession(mcpClientId, s.session_id);
  m.setState(s, STATE_LAUNCHING);
  let traceEnv: Record<string, string>;
  try {
    traceEnv = profiles.resolveProfile(args["trace_profile"], args["extra_env"]);
  } catch (e) {
    m.setState(s, STATE_STOPPED, { last_error: String((e as Error).message) });
    throw new ToolError(`invalid trace_profile/extra_env: ${(e as Error).message}`);
  }
  const tp = args["trace_profile"];
  const profileName = typeof tp === "string"
    ? tp
    : tp ? "custom" : profiles.DEFAULT_PROFILE;
  const headless = args["headless"] !== undefined ? !!args["headless"] : false;
  let res: chromeMod.StartResult;
  try {
    res = await chromeMod.startChromeAsync(
      m, s,
      args["url"],
      traceEnv,
      headless,
      args["extra_args"],
      args["timeout_s"] !== undefined ? args["timeout_s"] : 60,
    );
  } catch (e) {
    m.setState(s, STATE_CRASHED, { last_error: String((e as Error).message) });
    throw new ToolError(String((e as Error).message));
  }
  m.setState(s, STATE_RUNNING, {
    chrome_pid: res.pid,
    chrome_pgid: res.pgid,
    profile: profileName,
    effective_env: res.env_applied,
    devtools_ws: res.devtools_ws,
    devtools_port: res.devtools_port,
    gate_open: true,
    gate_session: 0,
    url_history: args["url"] ? [args["url"]] : [],
  });
  if (args["url"]) {
    s.url_history = [args["url"]];
  }
  // 挂 CDP client（lazy：真正第一次用时才建 ws）——TS 版 CdpClient 构造不阻塞
  attachCdp(m, s);
  const warnings: string[] = [];
  if (res.env_applied["MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT"] === "0" &&
      !res.env_applied["MOZ_DOM_JSCALL_MAX_FILE_BYTES"] &&
      !res.env_applied["MOZ_DOM_JSCALL_SAMPLE_EVERY"]) {
    warnings.push(
      "MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT=0 disables hot-loop folding; consider setting " +
      "MOZ_DOM_JSCALL_SAMPLE_EVERY (e.g. '10') or MOZ_DOM_JSCALL_MAX_FILE_BYTES to cap log size.",
    );
  }
  return makeResult({
    session_id: s.session_id,
    ...(warnings.length > 0 ? { warnings } : {}),
    trace_root: s.trace_root,
    chrome_pid: res.pid,
    devtools_ws: res.devtools_ws,
    headless,
    profile: profileName,
    env_applied: res.env_applied,
    removed_locks: res.removed_locks,
    chrome_log: res.chrome_log,
  });
});

tool(
  "browser_stop",
  "Stop chrome for the session: attempts graceful CDP Browser.close first (flushing renderer ring buffers), " +
  "falling back to SIGTERM -> grace -> SIGKILL on the process group, then waits for jsonl sizes to settle (non-blocking async). Returns compact " +
  "fixed-budget confirmation (action_completed, rc, exit_path, total_files, total_bytes, " +
  "by_category, source_files, bounded files summary). Pass include_files=true / max_files to inspect more files.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      grace_ms: { type: "integer", default: 3000 },
      include_files: {
        type: "boolean",
        default: false,
        description: "include per-request http_packet/*.json and extra files in the returned files array (still capped by max_files)",
      },
      max_files: {
        type: "integer",
        default: 25,
        maximum: 200,
        description: "max file entries returned in files[] to prevent output overflow (default 25, max 200)",
      },
    },
  },
)(async function browserStop(this: void, args: Args, mgr?: SessionManager): Promise<Record<string, any>> {
  const m = mgr || getMgr();
  const s = sessionOf(args, m);
  if (s.state !== STATE_RUNNING && s.state !== STATE_LAUNCHING && s.state !== STATE_CRASHED) {
    return makeResult({
      session_id: s.session_id,
      action_completed: true,
      state: s.state,
      note: "not running",
    });
  }
  let rc: number | null = null;
  let exitPath = "sigterm_grace";
  // v0.8.1: Try graceful CDP Browser.close first so renderers run
  // Isolate::Deinit + atexit(FlushAlgoTrace) before SIGTERM fallback.
  if (s.state === STATE_RUNNING && s.chrome_pgid) {
    let cdp = CDPClients.get(s.session_id);
    let ownedTmpCdp = false;
    if (!cdp && s.devtools_ws) {
      try {
        cdp = new CdpClient(s.devtools_ws);
        ownedTmpCdp = true;
      } catch {
        cdp = undefined;
      }
    }
    if (cdp) {
      try {
        await cdp.call("Browser.close", {}, 1200);
        const deadline = Date.now() + 1500;
        while (Date.now() < deadline && chromeMod.groupAlive(s.chrome_pgid)) {
          await new Promise((r) => setTimeout(r, 80));
        }
        if (!chromeMod.groupAlive(s.chrome_pgid)) {
          exitPath = "cdp_browser_close";
        }
      } catch {
        /* fallback to SIGTERM */
      } finally {
        if (ownedTmpCdp) {
          try { cdp.close(); } catch { /* ignore */ }
        }
      }
    }
  }
  dropCdp(s);
  if (s.chrome_pgid && exitPath !== "cdp_browser_close") {
    rc = await chromeMod.killGroupAsync(
      s.chrome_pgid, args["grace_ms"] !== undefined ? args["grace_ms"] : 3000);
  }
  await chromeMod.waitSilentAsync(s.trace_root, 1.0, 10.0);
  m.setState(s, STATE_STOPPED);

  const includeFiles = !!args["include_files"];
  const maxFiles = Math.min(Math.max(Number(args["max_files"] ?? 25), 0), 200);
  const allFiles: Array<Record<string, any>> = [];
  const byCategory: Record<string, { count: number; bytes: number }> = {};
  const addCat = (cat: string, bytes: number) => {
    if (!byCategory[cat]) byCategory[cat] = { count: 0, bytes: 0 };
    byCategory[cat].count += 1;
    byCategory[cat].bytes += bytes;
  };
  let totalFiles = 0;
  let totalBytes = 0;
  let scriptCount = 0;
  let scriptBytes = 0;
  let evalCount = 0;
  let evalBytes = 0;

  const classifyCategory = (rel: string): string => {
    const first = rel.split(path.sep)[0] || "";
    if (rel === "run.jsonl") return "domtrace";
    if (["jscall", "algo", "debugger", "http_packet", "blobs", "cookie", "storage", "event", "wasm", "entropy"].includes(first)) {
      return first;
    }
    return "other";
  };

  const walk = (dir: string) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir).sort();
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
      if (st.isDirectory()) {
        walk(p);
      } else if (fn.startsWith("script_") && fn.endsWith(".js")) {
        scriptCount += 1;
        scriptBytes += st.size;
      } else if (fn.startsWith("eval_") && fn.endsWith(".js")) {
        evalCount += 1;
        evalBytes += st.size;
      } else if (/\.(jsonl|bin|json)$/.test(fn)) {
        const rel = path.relative(s.trace_root, p);
        const cat = classifyCategory(rel);
        totalFiles += 1;
        totalBytes += st.size;
        addCat(cat, st.size);
        const isPerPacketJson = cat === "http_packet" && fn.endsWith(".json");
        if (!includeFiles && isPerPacketJson) continue;
        let lines: number | null = 0;
        let linesSkipped: string | undefined;
        if (fn.endsWith(".bin") || fn.endsWith(".json")) {
          lines = fn.endsWith(".bin") ? 0 : null;
        } else if (st.size > 32 * 1024 * 1024) {
          lines = null;
          linesSkipped = "file_gt_32mb";
        } else {
          try {
            lines = countLines(p);
          } catch {
            continue;
          }
        }
        allFiles.push({
          path: rel,
          bytes: st.size,
          lines,
          ...(linesSkipped ? { lines_skipped: linesSkipped } : {}),
        });
      }
    }
  };
  walk(s.trace_root);
  // Largest / most important trace files first; strictly cap to maxFiles so browser_stop NEVER overflows!
  allFiles.sort((a, b) => (b["bytes"] as number) - (a["bytes"] as number));
  const boundedFiles = allFiles.slice(0, maxFiles);
  const inventoryTruncated = totalFiles > boundedFiles.length;

  return makeResult({
    session_id: s.session_id,
    action_completed: true,
    state: STATE_STOPPED,
    rc,
    exit_path: exitPath,
    total_files: totalFiles,
    total_bytes: totalBytes,
    by_category: byCategory,
    inventory_truncated: inventoryTruncated,
    files: boundedFiles,
    source_files: {
      script_count: scriptCount,
      script_bytes: scriptBytes,
      eval_count: evalCount,
      eval_bytes: evalBytes,
      total_count: scriptCount + evalCount,
      total_bytes: scriptBytes + evalBytes,
    },
  }, { traceRoot: s.trace_root, toolName: "browser_stop" });
});

function countLines(p: string): number {
  const fd = fs.openSync(p, "r");
  try {
    const chunk = Buffer.allocUnsafe(1 << 18); // 256 KiB
    let n = 0;
    let lastWasNl = true;
    while (true) {
      const r = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (r === 0) break;
      const view = chunk.subarray(0, r);
      let pos = 0;
      while (pos < r) {
        const idx = view.indexOf(0x0a, pos);
        if (idx < 0) break;
        n++;
        pos = idx + 1;
      }
      lastWasNl = view[r - 1] === 0x0a;
    }
    if (!lastWasNl) n++;
    return n;
  } finally {
    fs.closeSync(fd);
  }
}

tool(
  "browser_navigate",
  "Navigate the page via CDP Page.navigate (no Runtime.enable — minimal " +
  "detectability footprint). Optional preload_script injects controlled JS via " +
  "Page.addScriptToEvaluateOnNewDocument before any page script executes (e.g. degraded-host testing).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      url: { type: "string" },
      target_id: {
        type: "string",
        description: "optional target_id from list_targets (defaults to main page target)",
      },
      preload_script: {
        type: "string",
        description: "optional JS source injected before page scripts via CDP Page.addScriptToEvaluateOnNewDocument",
      },
      wait_until: {
        type: "string", enum: ["load", "idle", "ms"], default: "load",
      },
      timeout_ms: { type: "integer", default: 30000 },
    },
    required: ["url"],
  },
)(async function browserNavigate(this: void, args: Args, mgr?: SessionManager) {
  const m = mgr || getMgr();
  const s = sessionOf(args, m);
  const cli = cdpFor(s);
  const t0 = Date.now();
  const targetId = typeof args["target_id"] === "string" ? args["target_id"] : undefined;
  let preloadIdentifier: string | null = null;
  let res: Record<string, any>;
  try {
    if (typeof args["preload_script"] === "string" && args["preload_script"].length > 0) {
      const pre = await cli.addScriptToEvaluateOnNewDocument(
        args["preload_script"],
        args["timeout_ms"] !== undefined ? Math.min(args["timeout_ms"], 10000) : 10000,
        targetId,
      );
      preloadIdentifier = typeof pre["identifier"] === "string" ? pre["identifier"] : null;
    }
    res = await cli.navigate(
      args["url"],
      args["timeout_ms"] !== undefined ? args["timeout_ms"] : 30000,
      targetId,
    );
  } catch (e) {
    if (e instanceof CdpError) throw new ToolError(e.message);
    throw e;
  }
  const t1 = Date.now();
  if (args["wait_until"] === "idle") {
    await cli.waitNetworkIdle(5.0);
  }
  s.url_history.push(args["url"]);
  return makeResult({
    frame_id: res["frameId"],
    loader_id: res["loaderId"],
    error_text: res["errorText"],
    final_url: args["url"],
    ...(preloadIdentifier ? { preload_script_id: preloadIdentifier } : {}),
    ts_start_ms: t0,
    ts_end_ms: t1,
  });
});

tool(
  "eval_js",
  "Evaluate JS in the page (or a specific iframe/Worker target_id from list_targets) " +
  "via CDP Runtime.evaluate (single-shot call; Runtime.enable is NOT used).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      expression: { type: "string" },
      target_id: {
        type: "string",
        description: "optional target_id from list_targets (iframe, worker, service_worker, or page; defaults to main page)",
      },
      await_promise: { type: "boolean", default: false },
      return_by_value: { type: "boolean", default: true },
      timeout_ms: { type: "integer", default: 10000 },
    },
    required: ["expression"],
  },
)(async function evalJs(this: void, args: Args, mgr?: SessionManager) {
  const m = mgr || getMgr();
  const s = sessionOf(args, m);
  const cli = cdpFor(s);
  const targetId = typeof args["target_id"] === "string" ? args["target_id"] : undefined;
  let res: Record<string, any>;
  try {
    res = await cli.evaluate(
      args["expression"],
      !!args["await_promise"],
      args["return_by_value"] !== undefined ? !!args["return_by_value"] : true,
      args["timeout_ms"] !== undefined ? args["timeout_ms"] : 10000,
      targetId,
    );
  } catch (e) {
    if (e instanceof CdpError) throw new ToolError(e.message);
    throw e;
  }
  return makeResult({
    ...(targetId ? { target_id: targetId } : {}),
    result: res["result"],
    exception_details: res["exceptionDetails"],
  });
});

tool(
  "set_trace_config",
  "Two-level semantics: (a) before/next start — write pending profile " +
  "(effective on next browser_start); (b) while running — ONLY the gate " +
  "file is legal (MOZ_DOM_TRACE_GATE: exists=open, removed=close; " +
  "session++ each toggle). env vars are startup-cached: changing them " +
  "requires restart.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      profile: {
        oneOf: [{ type: "string" }, { type: "object" }],
        description: "profile for NEXT start (ignored when chrome running)",
      },
      gate: { type: "string", enum: ["open", "close", null] },
    },
  },
)(function setTraceConfig(this: void, args: Args, mgr?: SessionManager): Record<string, any> {
  const m = mgr || getMgr();
  const s = sessionOf(args, m);
  const running = s.state === STATE_RUNNING || s.state === STATE_LAUNCHING;
  let warning: string | null = null;
  let applied: string | null = null;
  let gateOpen: boolean | null = null;
  let gateSession = s.gate_session !== null && s.gate_session !== undefined ? s.gate_session : 0;

  let profileArg = args["profile"];
  let gate = args["gate"];
  if (gate !== null && gate !== undefined && !running) {
    warning = "gate control requires a running chrome (gate file is polled by chrome)";
    gate = null;
  }

  if (profileArg !== null && profileArg !== undefined) {
    if (running) {
      warning = (
        "env vars (MOZ_DOM_*) are read once at chrome startup and cached — " +
        "changing profile requires restart; stored as pending_profile for " +
        "next browser_start");
    }
    applied = "next_start";
    try {
      const env = profiles.resolveProfile(profileArg, null);
      s.pending_profile = profileArg;
      s.effective_env = env;
    } catch (e) {
      throw new ToolError(`invalid profile: ${(e as Error).message}`);
    }
  } else if (gate !== null && gate !== undefined) {
    applied = "runtime_gate";
  } else {
    applied = running ? "runtime_gate" : "next_start";
  }

  if (gate !== null && gate !== undefined && running) {
    let gatePath = s.effective_env["MOZ_DOM_TRACE_GATE"] || null;
    if (!gatePath) {
      // 未显式配 gate env：默认 trace_root/trace.gate（存在=开、删除=关）
      gatePath = path.join(s.trace_root, "trace.gate");
      warning = (warning || "") + (
        " | MOZ_DOM_TRACE_GATE not set at start; defaulting to " +
        `${gatePath} — chrome will only honor it if started with ` +
        "MOZ_DOM_TRACE_GATE pointing here");
    }
    try {
      if (gate === "open") {
        fs.writeFileSync(gatePath, String(gateSession + 1), "utf8");
        gateOpen = true;
      } else {
        if (fs.existsSync(gatePath)) fs.unlinkSync(gatePath);
        gateOpen = false;
      }
      gateSession += 1;
    } catch (e) {
      throw new ToolError(`gate file error: ${(e as Error).message}`);
    }
    s.gate_path = gatePath;
    s.gate_open = gateOpen;
    s.gate_session = gateSession;
  }

  return makeResult({
    applied,
    effective_env: s.effective_env,
    gate_session: gateSession,
    gate_open: gateOpen,
    warning,
  });
});

tool(
  "browser_status",
  "Control-plane status: chrome alive/pid/cpu/mem/current_url/devtools/gate/uptime.",
  {
    type: "object",
    properties: { session_id: { type: "string" } },
  },
)(function browserStatus(this: void, args: Args, mgr?: SessionManager): Record<string, any> {
  const m = mgr || getMgr();
  const s = sessionOf(args, m);
  let alive = false;
  let cpu: number | null = null;
  let mem: number | null = null;
  if (s.chrome_pid) {
    alive = chromeMod.groupAlive(s.chrome_pgid || s.chrome_pid);
    if (alive) {
      try {
        const stat = fs.readFileSync(`/proc/${s.chrome_pid}/stat`, "utf8");
        const rparen = stat.lastIndexOf(")");
        const parts = stat.slice(rparen + 2).split(" ");
        const utime = parseInt(parts[11], 10);
        const stime = parseInt(parts[12], 10);
        cpu = (utime + stime) / 100;
      } catch {
        /* macOS 等无 /proc 系统忽略 cpu 读取 */
      }
      try {
        const statm = fs.readFileSync(`/proc/${s.chrome_pid}/statm`, "utf8").trim();
        mem = parseInt(statm.split(" ")[1], 10) * 4096;
      } catch {
        /* mem 缺失不致命 */
      }
      if (cpu === null || mem === null) {
        const psMetrics = chromeMod.readProcessMetrics(s.chrome_pid, s.chrome_pgid);
        if (cpu === null && psMetrics.cpu_s !== null) cpu = psMetrics.cpu_s;
        if (mem === null && psMetrics.mem_bytes !== null) mem = psMetrics.mem_bytes;
      }
    }
  }
  const currentUrl = s.url_history.length > 0 ? s.url_history[s.url_history.length - 1] : null;
  let uptimeS: number | null = null;
  try {
    const created = Date.parse(
      s.created.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
    uptimeS = Math.round((Date.now() - created) / 1000 * 10) / 10;
  } catch {
    /* created 非法 → null */
  }
  return makeResult({
    session_id: s.session_id,
    state: s.state,
    chrome_alive: alive,
    pid: alive ? s.chrome_pid : null,
    cpu_s: cpu,
    mem_bytes: mem,
    current_url: currentUrl,
    devtools_ws: alive ? s.devtools_ws : null,
    gate_open: s.gate_open,
    uptime_s: uptimeS,
  });
});
