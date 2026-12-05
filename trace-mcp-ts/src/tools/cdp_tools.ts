/** CDP multi-target, declarative Fetch, and server-side Debugger logpoint tools. */
import { Session, SessionManager } from "../session";
import { CdpClient, CdpError } from "../cdp";
import { CdpFetchEngine, FetchRuleInput } from "../cdp-fetch";
import { CdpDebuggerEngine, LogpointInput } from "../cdp-debugger";
import { ToolError, makeResult, tool } from "./common";
import { cdpFor, getMgr, sessionOf } from "./control";

type Args = Record<string, any>;

const FetchEngines = new WeakMap<CdpClient, CdpFetchEngine>();
const DebuggerEngines = new WeakMap<CdpClient, CdpDebuggerEngine>();

function fetchEngineFor(s: Session): CdpFetchEngine {
  const cli = cdpFor(s);
  let eng = FetchEngines.get(cli);
  if (!eng) {
    eng = new CdpFetchEngine(cli);
    FetchEngines.set(cli, eng);
    cli.onClose(() => {
      eng!.dispose();
      FetchEngines.delete(cli);
    });
  }
  return eng;
}

function debuggerEngineFor(s: Session): CdpDebuggerEngine {
  const cli = cdpFor(s);
  let eng = DebuggerEngines.get(cli);
  if (!eng) {
    eng = new CdpDebuggerEngine(cli, s.trace_root);
    DebuggerEngines.set(cli, eng);
    cli.onClose(() => {
      eng!.dispose();
      DebuggerEngines.delete(cli);
    });
  }
  return eng;
}

tool(
  "list_targets",
  "List CDP execution targets (main page, cross-origin iframes, DedicatedWorkers, " +
  "SharedWorkers, ServiceWorkers) tracked via Target.setAutoAttach & Target.setDiscoverTargets. " +
  "Returns target_id, session_id, type, url, title, parent_id, and alive status for targeting " +
  "eval_js, browser_navigate, set_fetch_rules, and debugger_logpoints.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      refresh: {
        type: "boolean",
        default: true,
        description: "query Target.getTargets to merge newly created targets (e.g. ServiceWorkers)",
      },
      include_detached: {
        type: "boolean",
        default: false,
        description: "include previously detached/destroyed targets in the returned list",
      },
    },
  },
)(async function listTargetsTool(this: void, args: Args, mgr?: SessionManager) {
  const m = mgr || getMgr();
  const s = sessionOf(args, m);
  const cli = cdpFor(s);
  try {
    const targets = await cli.listTargets(
      args["refresh"] !== false,
      Boolean(args["include_detached"]),
    );
    return makeResult({
      session_id: s.session_id,
      main_page_target_id: cli.getMainPageTargetId(),
      total: targets.length,
      targets,
    });
  } catch (e) {
    if (e instanceof CdpError) throw new ToolError(e.message);
    throw e;
  }
});

const FETCH_RULE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", description: "optional rule ID (auto-generated if omitted)" },
    url_pattern: {
      type: "string",
      description: "URL match pattern: CDP glob with '*'/'?' (e.g. '*api/sign*'), plain substring, or 'regex:<expr>'",
    },
    resource_type: {
      type: "string",
      description: "optional CDP ResourceType filter (Script, XHR, Fetch, Document, Stylesheet, Image, WebSocket, Other)",
    },
    method: { type: "string", description: "optional HTTP method filter (e.g. GET, POST)" },
    target_id: { type: "string", description: "optional target_id scope (defaults to all attached targets & auto-attached children)" },
    action: {
      type: "string",
      enum: ["fulfill", "modify_request", "fail", "passthrough"],
      description: "'fulfill' replies with mock/local file; 'modify_request' alters headers/url/method/post_data; 'fail' aborts request; 'passthrough' continues unchanged",
    },
    status: { type: "integer", default: 200, description: "HTTP status code for action='fulfill'" },
    status_text: { type: "string", description: "optional HTTP status phrase for action='fulfill'" },
    headers: {
      description: "response headers for action='fulfill' (object map or [{name, value}] array); stale Content-Encoding/Content-Length are automatically normalized unless preserve_encoding=true",
      oneOf: [
        { type: "object" },
        { type: "array", items: { type: "object", properties: { name: { type: "string" }, value: { type: "string" } } } },
      ],
    },
    body: { type: "string", description: "UTF-8 response body for action='fulfill'" },
    body_base64: { type: "string", description: "base64-encoded binary response body for action='fulfill'" },
    file_path: { type: "string", description: "absolute local file path served as response body for action='fulfill' (re-read per hit)" },
    preserve_encoding: {
      type: "boolean",
      default: false,
      description: "false (default) strips Content-Encoding and recomputes exact Content-Length for uncompressed body/file_path; true keeps caller Content-Encoding verbatim",
    },
    override_url: { type: "string", description: "replacement URL for action='modify_request'" },
    override_method: { type: "string", description: "replacement HTTP method for action='modify_request'" },
    override_headers: { type: "object", description: "headers merged into request for action='modify_request'" },
    override_post_data: { type: "string", description: "replacement UTF-8 POST body for action='modify_request'" },
    error_reason: { type: "string", default: "BlockedByClient", description: "CDP ErrorReason for action='fail' (e.g. BlockedByClient, Failed, TimedOut)" },
  },
  required: ["url_pattern", "action"],
};

tool(
  "set_fetch_rules",
  "Declarative CDP Fetch interception, mock, and local-file replay engine. " +
  "All Fetch.requestPaused events are matched and fulfilled/continued automatically inside the MCP process " +
  "with automatic Content-Encoding/Content-Length normalization and multi-target auto-attach propagation.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      action: {
        type: "string",
        enum: ["set", "add", "remove", "clear", "list"],
        default: "set",
        description: "'set' replaces all rules; 'add' upserts rules; 'remove' deletes rule_ids; 'clear' disables Fetch interception; 'list' inspects rules and hit stats",
      },
      rules: {
        type: "array",
        items: FETCH_RULE_SCHEMA,
        description: "rules for action='set' or 'add'",
      },
      rule_ids: {
        type: "array",
        items: { type: "string" },
        description: "rule IDs for action='remove'",
      },
      include_recent_hits: { type: "boolean", default: true },
      recent_hits_limit: { type: "integer", default: 30, maximum: 100 },
    },
  },
)(async function setFetchRulesTool(this: void, args: Args, mgr?: SessionManager) {
  const m = mgr || getMgr();
  const s = sessionOf(args, m);
  const eng = fetchEngineFor(s);
  const action = String(args["action"] || "set");
  try {
    if (action === "set") {
      await eng.setRules(Array.isArray(args["rules"]) ? (args["rules"] as FetchRuleInput[]) : []);
    } else if (action === "add") {
      await eng.addRules(Array.isArray(args["rules"]) ? (args["rules"] as FetchRuleInput[]) : []);
    } else if (action === "remove") {
      const ids = Array.isArray(args["rule_ids"]) ? args["rule_ids"].map(String) : [];
      await eng.removeRules(ids);
    } else if (action === "clear") {
      await eng.clear();
    } else if (action !== "list") {
      throw new ToolError(`Unknown set_fetch_rules action '${action}'`);
    }
    const rules = eng.getRules();
    const out: Record<string, unknown> = {
      session_id: s.session_id,
      action,
      active_rule_count: rules.length,
      enabled_sessions: eng.getEnabledSessionCount(),
      rules,
    };
    if (args["include_recent_hits"] !== false) {
      out["recent_hits"] = eng.getRecentHits(Number(args["recent_hits_limit"] ?? 30));
    }
    return makeResult(out);
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError((e as Error).message);
  }
});

const LOGPOINT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", description: "optional logpoint ID (auto-generated if omitted)" },
    url: { type: "string", description: "exact script URL (used with Debugger.setBreakpointByUrl)" },
    url_regex: { type: "string", description: "script URL regex (used with Debugger.setBreakpointByUrl)" },
    script_id: { type: "string", description: "exact CDP scriptId from action='list_scripts' (used with Debugger.setBreakpoint for minified/eval scripts)" },
    line: { type: "integer", minimum: 1, description: "1-based line number" },
    column: { type: "integer", minimum: 0, default: 0, description: "0-based column number (for minified single-line scripts)" },
    condition: { type: "string", description: "optional JS condition evaluated natively by V8 before pausing" },
    expressions: {
      type: "array",
      items: { type: "string" },
      description: "JS expressions evaluated in the paused frame (circular-safe, depth- and byte-clamped)",
    },
    capture_scope: { type: "boolean", default: false, description: "capture bounded local/closure scope variables (skips global)" },
    capture_stack: { type: "boolean", default: true, description: "capture top call stack frames" },
    max_stack_frames: { type: "integer", default: 8, minimum: 1, maximum: 32 },
    max_hits: { type: "integer", default: 50, minimum: 1, maximum: 1000, description: "auto-removes breakpoint after this many hits" },
    max_value_bytes: { type: "integer", default: 2048, minimum: 128, maximum: 32768, description: "max serialized UTF-8 bytes per evaluated expression/scope" },
    max_depth: { type: "integer", default: 3, minimum: 1, maximum: 6, description: "max object nesting depth" },
    pause_watchdog_ms: { type: "integer", default: 1500, minimum: 200, maximum: 5000, description: "auto-resume watchdog timeout per pause" },
    target_id: { type: "string", description: "target_id from list_targets, or 'all' (defaults to main page target)" },
  },
  required: ["line"],
};

tool(
  "debugger_logpoints",
  "Server-side batch Debugger sampling / logpoint engine. Installs breakpoints by URL or exact " +
  "(script_id, 1-based line, 0-based column), evaluates expressions in-frame with depth/byte clamping, " +
  "writes hits to <trace_root>/debugger/logpoints.jsonl, and immediately calls Debugger.resume under an " +
  "unconditional pause watchdog (auto-retires after max_hits).",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      action: {
        type: "string",
        enum: ["set", "add", "remove", "clear", "read", "list_scripts"],
        default: "read",
        description: "'set'/'add' install logpoints; 'read' returns sampled hits & log_file; 'list_scripts' lists Debugger.scriptParsed script_ids; 'remove'/'clear' remove breakpoints & disable Debugger",
      },
      logpoints: {
        type: "array",
        items: LOGPOINT_SCHEMA,
        description: "logpoint definitions for action='set' or 'add'",
      },
      logpoint_ids: {
        type: "array",
        items: { type: "string" },
        description: "IDs for action='remove'",
      },
      logpoint_id: { type: "string", description: "optional filter for action='read'" },
      target_id: { type: "string", description: "optional target_id filter for action='read' or 'list_scripts' ('all' enables across all attached targets)" },
      url_contains: { type: "string", description: "optional URL substring filter for action='list_scripts'" },
      offset: { type: "integer", default: 0, minimum: 0 },
      limit: { type: "integer", default: 100, minimum: 1, maximum: 500 },
    },
  },
)(async function debuggerLogpointsTool(this: void, args: Args, mgr?: SessionManager) {
  const m = mgr || getMgr();
  const s = sessionOf(args, m);
  const eng = debuggerEngineFor(s);
  const action = String(args["action"] || "read");
  try {
    if (action === "list_scripts") {
      const scripts = await eng.listScripts({
        target_id: typeof args["target_id"] === "string" ? args["target_id"] : undefined,
        url_contains: typeof args["url_contains"] === "string" ? args["url_contains"] : undefined,
        limit: args["limit"] !== undefined ? Number(args["limit"]) : 200,
      });
      return makeResult({
        session_id: s.session_id,
        action,
        total: scripts.length,
        scripts,
      }, { traceRoot: s.trace_root, toolName: "debugger_logpoints" });
    }
    if (action === "set") {
      const lps = await eng.setLogpoints(
        Array.isArray(args["logpoints"]) ? (args["logpoints"] as LogpointInput[]) : [],
      );
      return makeResult({
        session_id: s.session_id,
        action,
        logpoints: lps,
        log_file: eng.getLogFilePath(),
        watchdog_resumes: eng.getWatchdogResumeCount(),
      });
    }
    if (action === "add") {
      const lps = await eng.addLogpoints(
        Array.isArray(args["logpoints"]) ? (args["logpoints"] as LogpointInput[]) : [],
      );
      return makeResult({
        session_id: s.session_id,
        action,
        logpoints: lps,
        log_file: eng.getLogFilePath(),
        watchdog_resumes: eng.getWatchdogResumeCount(),
      });
    }
    if (action === "remove") {
      const ids = Array.isArray(args["logpoint_ids"]) ? args["logpoint_ids"].map(String) : [];
      const lps = await eng.removeLogpoints(ids);
      return makeResult({
        session_id: s.session_id,
        action,
        logpoints: lps,
        log_file: eng.getLogFilePath(),
        watchdog_resumes: eng.getWatchdogResumeCount(),
      });
    }
    if (action === "clear") {
      await eng.clear();
      return makeResult({
        session_id: s.session_id,
        action,
        logpoints: [],
        log_file: eng.getLogFilePath(),
        watchdog_resumes: eng.getWatchdogResumeCount(),
      });
    }
    if (action === "read") {
      const res = eng.readHits({
        logpoint_id: typeof args["logpoint_id"] === "string" ? args["logpoint_id"] : undefined,
        target_id: typeof args["target_id"] === "string" ? args["target_id"] : undefined,
        offset: args["offset"] !== undefined ? Number(args["offset"]) : 0,
        limit: args["limit"] !== undefined ? Number(args["limit"]) : 100,
      });
      return makeResult({
        session_id: s.session_id,
        action,
        ...res,
        logpoints: eng.getLogpoints(),
      }, { traceRoot: s.trace_root, toolName: "debugger_logpoints" });
    }
    throw new ToolError(`Unknown debugger_logpoints action '${action}'`);
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError((e as Error).message);
  }
});
