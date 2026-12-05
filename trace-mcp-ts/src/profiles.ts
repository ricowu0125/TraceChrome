/** trace 预设表（设计文档 §4.0）——Python 版 1:1 移植。
 * profile → MOZ_DOM_* env 映射；auto 追加 MOZ_DOM_TRACE_ASYNC=0
 * （TRACE_FILE / TRACE_RUN_ID 由 chrome.ts 按会话注入）。
 */

export class EnvError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "EnvError";
  }
}

// 已知 MOZ_DOM_* env 名单（白名单校验 extra_env，防拼写静默失效）。
export const KNOWN_MOZ_DOM_VARS = new Set([
  "MOZ_DOM_TRACE", "MOZ_DOM_TRACE_FILE", "MOZ_DOM_TRACE_ASYNC",
  "MOZ_DOM_TRACE_LIMIT", "MOZ_DOM_TRACE_GATE", "MOZ_DOM_TRACE_RUN_ID",
  "MOZ_DOM_TRACE_GATE_POLL_MS", "MOZ_DOM_TRACE_GATE_SESSION",
  "MOZ_DOM_TRACE_STACK", "MOZ_DOM_TRACE_VALUE", "MOZ_DOM_TRACE_DEPTH",
  "MOZ_DOM_EVENT_TRACE_FULL", "MOZ_DOM_EVENT_TRACE",
  "MOZ_DOM_EVENT_TRACE_FILE", "MOZ_DOM_EVENT_DISPATCH",
  "MOZ_DOM_EVENT_DISPATCH_FILE", "MOZ_DOM_EVENT_LISTENER",
  "MOZ_DOM_EVENT_SAMPLING", "MOZ_DOM_EVENT_SAMPLING_RATE",
  "MOZ_DOM_EVENT_SAMPLING_UR", "MOZ_DOM_EVENT_SAMPLING_POLICY",
  "MOZ_DOM_EVENT_TARGET_DUMP", "MOZ_DOM_EVENT_TARGET_DUMP_FILE",
  "MOZ_DOM_EVENT_PAYLOAD", "MOZ_DOM_EVENT_PAYLOAD_MAX",
  "MOZ_DOM_STORAGE_TRACE_FILE", "MOZ_DOM_STORAGE_TRACE",
  "MOZ_DOM_STORAGE_IDB_TRACE_FILE", "MOZ_DOM_STORAGE_IDB_TRACE",
  "MOZ_DOM_STORAGE_CACHE_TRACE_FILE", "MOZ_DOM_STORAGE_CACHE_TRACE",
  "MOZ_DOM_COOKIE_TRACE_FILE", "MOZ_DOM_COOKIE_TRACE",
  "MOZ_DOM_COOKIE_SET", "MOZ_DOM_COOKIE_GET", "MOZ_DOM_COOKIE_HTTP",
  "MOZ_DOM_JSCALL_TRACE", "MOZ_DOM_JSCALL_TRACE_FILE",
  "MOZ_DOM_JSCALL_LIMIT", "MOZ_DOM_JSCALL_NATIVE",
  "MOZ_DOM_JSCALL_SCRIPTED", "MOZ_DOM_JSCALL_SOURCE",
  "MOZ_DOM_JSCALL_SCRIPT_URL", "MOZ_DOM_JSCALL_SCRIPT_LIMIT",
  "MOZ_DOM_JSCALL_OPCODE_TRACE", "MOZ_DOM_JSCALL_OPCODE_URL",
  "MOZ_DOM_JSCALL_OPCODE_TRACE_FILE", "MOZ_DOM_JSCALL_OPCODE_LIMIT",
  "MOZ_DOM_WASM_DUMP", "MOZ_DOM_WASM_INSN", "MOZ_DOM_WASM_CALL",
  "MOZ_DOM_WASM_TRACE_FILE", "MOZ_DOM_WASM_LIMIT",
  "MOZ_DOM_HTTP_PACKET_TRACE", "MOZ_DOM_HTTP_PACKET_TRACE_DIR",
  "MOZ_DOM_HTTP_PACKET_TRACE_MAX_PENDING",
  "MOZ_DOM_HTTP_PACKET_BODY_MAX_BYTES", // MCP-3（Chromium 版扩展）
  "MOZ_DOM_HTTP_PACKET_CAPTURE_URL",    // MCP-3（Chromium 版扩展）
  "MOZ_DOM_WS_TRACE", "MOZ_DOM_WS_MAX_BYTES", "MOZ_DOM_WS_TRACE_FILE",
  "MOZ_DOM_WS_ASYNC",
  "MOZ_DOM_TRACE_OPERATORS", "MOZ_DOM_TRACE_INTERNAL",
  "MOZ_DOM_TRACE_UNFILTER", "MOZ_DOM_TRACE_PTYPE",
  "MOZ_DOM_JSCALL_DURATION", "MOZ_DOM_JSCALL_BASELINE",
  "MOZ_DOM_JSCALL_DETAIL_SCRIPT_URL", "MOZ_DOM_JSCALL_DETAIL_NATIVE",
  "MOZ_DOM_JSCALL_MAX_VALUE_BYTES", "MOZ_DOM_JSCALL_CLOSURE_URL",
  "MOZ_DOM_JSCALL_CLOSURE_MAX_BYTES",
  "MOZ_DOM_WASM_DUMP_MAX", "MOZ_DOM_WASM_DUMP_TOTAL",
  "MOZ_DOM_WASM_INSN_FUNC_INDEX", "MOZ_DOM_WASM_INSN_MAX_FUNCS",
  "MOZ_DOM_WASM_INSN_MAX_BYTES", "MOZ_DOM_WASM_MEM_BYTES",
  "MOZ_DOM_WASM_CALL_MAX",
  "MOZ_DOM_TRACE_MAX_VALUE_BYTES",
  "MOZ_DOM_TRACE_BLOB_MAX_BYTES",
  "MOZ_DOM_JSCALL_CAUGHT_EXCEPTION",
  "MOZ_DOM_ENTROPY_TRACE",
  "MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT",
  "MOZ_DOM_JSCALL_ASYNC",
  "MOZ_DOM_JSCALL_SAMPLE_EVERY",
  "MOZ_DOM_JSCALL_QUEUE_MAX_BYTES",
  "MOZ_DOM_JSCALL_MAX_RECORDS",
  "MOZ_DOM_JSCALL_MAX_FILE_BYTES",
  "MOZ_DOM_TRACE_STACK_DEPTH",
  "MOZ_DOM_TRACE_SELFTEST",
  "MOZ_DOM_ALGO_TRACE",
  "MOZ_DOM_ALGO_ANCHORS",
  "MOZ_DOM_ALGO_URL",
  "MOZ_DOM_ALGO_LIMIT",
  "MOZ_DOM_ALGO_RING",
  "MOZ_DOM_ALGO_VM_DISPATCH",
  "MOZ_DOM_ALGO_KEYED",
]);

export const PROFILES: Record<string, Record<string, string>> = {
  // DOM get/set 基线
  minimal: {
    MOZ_DOM_TRACE: "1",
  },
  // M2 全量：DOM + event + storage + cookie 锚点
  dom: {
    MOZ_DOM_TRACE: "1",
    MOZ_DOM_EVENT_TRACE_FULL: "1",
    MOZ_DOM_STORAGE_TRACE: "1",
    MOZ_DOM_STORAGE_IDB_TRACE: "1",
    MOZ_DOM_COOKIE_TRACE: "1",
  },
  // 默认：jscall 调用树需要
  jscall: {
    MOZ_DOM_TRACE: "1",
    MOZ_DOM_EVENT_TRACE_FULL: "1",
    MOZ_DOM_STORAGE_TRACE: "1",
    MOZ_DOM_STORAGE_IDB_TRACE: "1",
    MOZ_DOM_COOKIE_TRACE: "1",
    MOZ_DOM_JSCALL_TRACE: "1",
    MOZ_DOM_JSCALL_SOURCE: "1",
  },
  // 逐字节码（体积大，按需）
  "jscall-opcode": {
    MOZ_DOM_TRACE: "1",
    MOZ_DOM_EVENT_TRACE_FULL: "1",
    MOZ_DOM_STORAGE_TRACE: "1",
    MOZ_DOM_STORAGE_IDB_TRACE: "1",
    MOZ_DOM_COOKIE_TRACE: "1",
    MOZ_DOM_JSCALL_TRACE: "1",
    MOZ_DOM_JSCALL_SOURCE: "1",
    MOZ_DOM_JSCALL_OPCODE_TRACE: "1",
  },
  // wasm 分析
  wasm: {
    MOZ_DOM_TRACE: "1",
    MOZ_DOM_EVENT_TRACE_FULL: "1",
    MOZ_DOM_STORAGE_TRACE: "1",
    MOZ_DOM_STORAGE_IDB_TRACE: "1",
    MOZ_DOM_COOKIE_TRACE: "1",
    MOZ_DOM_JSCALL_TRACE: "1",
    MOZ_DOM_JSCALL_SOURCE: "1",
    MOZ_DOM_WASM_DUMP: "1",
    MOZ_DOM_WASM_INSN: "1",
    MOZ_DOM_WASM_CALL: "1",
  },
  // MCP-3 抓包：jscall + http_packet + WS（origin 双查闭环需 jscall 调用树）
  network: {
    MOZ_DOM_TRACE: "1",
    MOZ_DOM_EVENT_TRACE_FULL: "1",
    MOZ_DOM_STORAGE_TRACE: "1",
    MOZ_DOM_STORAGE_IDB_TRACE: "1",
    MOZ_DOM_COOKIE_TRACE: "1",
    MOZ_DOM_JSCALL_TRACE: "1",
    MOZ_DOM_JSCALL_SOURCE: "1",
    MOZ_DOM_HTTP_PACKET_TRACE: "1",
    MOZ_DOM_HTTP_PACKET_BODY_MAX_BYTES: "16777216",
    MOZ_DOM_WS_TRACE: "1",
  },
  // 全开（对拍/验收；逐字节码 OPCODE_TRACE 已剥离至 jscall-opcode 档防体积爆炸）
  full: {
    MOZ_DOM_TRACE: "1",
    MOZ_DOM_EVENT_TRACE_FULL: "1",
    MOZ_DOM_STORAGE_TRACE: "1",
    MOZ_DOM_STORAGE_IDB_TRACE: "1",
    MOZ_DOM_COOKIE_TRACE: "1",
    MOZ_DOM_JSCALL_TRACE: "1",
    MOZ_DOM_JSCALL_SOURCE: "1",
    MOZ_DOM_WASM_DUMP: "1",
    MOZ_DOM_WASM_INSN: "1",
    MOZ_DOM_WASM_CALL: "1",
    MOZ_DOM_WASM_MEM_BYTES: "256",
    MOZ_DOM_ALGO_ANCHORS: "1",
    MOZ_DOM_HTTP_PACKET_TRACE: "1",
    MOZ_DOM_HTTP_PACKET_BODY_MAX_BYTES: "16777216",
    MOZ_DOM_WS_TRACE: "1",
    MOZ_DOM_TRACE_OPERATORS: "1",
    MOZ_DOM_TRACE_INTERNAL: "1",
    MOZ_DOM_JSCALL_NATIVE: "1",
    MOZ_DOM_JSCALL_CAUGHT_EXCEPTION: "1",
    // Date.now / performance.now / getRandomValues 全量字节。旧约定不放进 full，
    // 沙箱对拍证明不记 Date.now 会把 VM 带进错误分支。
    MOZ_DOM_ENTROPY_TRACE: "1",
    MOZ_DOM_TRACE_MAX_VALUE_BYTES: "16384",
    MOZ_DOM_TRACE_UNFILTER:
      "requestAnimationFrame,cancelAnimationFrame,clearTimeout,clearInterval," +
      "getComputedStyle,scrollTo,scrollBy,getBoundingClientRect",
  },
  // v0.8.0 算法纯算档：full 全部通道 + V8 Ignition 带操作数值运算符/S-Box 查表/VM 分发标记/编解码锚点
  // + Wasm 线性内存前后快照 + chrome.ts 自动注入 --js-flags=--no-sparkplug --no-maglev --no-turbofan 防 JIT 逃逸
  algo: {
    MOZ_DOM_TRACE: "1",
    MOZ_DOM_EVENT_TRACE_FULL: "1",
    MOZ_DOM_STORAGE_TRACE: "1",
    MOZ_DOM_STORAGE_IDB_TRACE: "1",
    MOZ_DOM_COOKIE_TRACE: "1",
    MOZ_DOM_JSCALL_TRACE: "1",
    MOZ_DOM_JSCALL_SOURCE: "1",
    MOZ_DOM_WASM_DUMP: "1",
    MOZ_DOM_WASM_INSN: "1",
    MOZ_DOM_WASM_CALL: "1",
    MOZ_DOM_WASM_MEM_BYTES: "256",
    MOZ_DOM_HTTP_PACKET_TRACE: "1",
    MOZ_DOM_HTTP_PACKET_BODY_MAX_BYTES: "16777216",
    MOZ_DOM_WS_TRACE: "1",
    MOZ_DOM_TRACE_OPERATORS: "1",
    MOZ_DOM_TRACE_INTERNAL: "1",
    MOZ_DOM_JSCALL_NATIVE: "1",
    MOZ_DOM_JSCALL_CAUGHT_EXCEPTION: "1",
    MOZ_DOM_ENTROPY_TRACE: "1",
    MOZ_DOM_TRACE_MAX_VALUE_BYTES: "16384",
    MOZ_DOM_ALGO_TRACE: "1",
    MOZ_DOM_ALGO_ANCHORS: "1",
    MOZ_DOM_ALGO_URL: "1",
    MOZ_DOM_ALGO_LIMIT: "500000",
    MOZ_DOM_ALGO_RING: "100000",
    MOZ_DOM_ALGO_VM_DISPATCH: "1",
    MOZ_DOM_ALGO_KEYED: "1",
    MOZ_DOM_TRACE_UNFILTER:
      "requestAnimationFrame,cancelAnimationFrame,clearTimeout,clearInterval," +
      "getComputedStyle,scrollTo,scrollBy,getBoundingClientRect",
  },
};

export const DEFAULT_PROFILE = "full";

// MCP server 启动 chrome 时必然追加的（不含 TRACE_FILE/RUN_ID）
export const AUTO_ENV: Record<string, string> = { MOZ_DOM_TRACE_ASYNC: "0" };

export type TraceProfileArg = string | Record<string, unknown> | null | undefined;

function checkVar(name: string): void {
  if (!name.startsWith("MOZ_DOM_")) {
    throw new EnvError(`env '${name}' rejected: must be MOZ_DOM_*`);
  }
  if (!KNOWN_MOZ_DOM_VARS.has(name)) {
    throw new EnvError(
      `env '${name}' not in known MOZ_DOM_* whitelist ` +
      `(env 是启动缓存语义，拼错会静默失效——见设计文档 §4.1)`);
  }
}

function scalar(name: string, v: unknown): string {
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return v;
  throw new EnvError(`env '${name}' value must be scalar, got ${typeof v}`);
}

export function resolveProfile(
  traceProfile: TraceProfileArg,
  _extraEnv?: Record<string, unknown> | null,
): Record<string, string> {
  const extraEnv = _extraEnv || {};
  const env: Record<string, string> = {};

  const tp = traceProfile === null || traceProfile === undefined
    ? DEFAULT_PROFILE
    : traceProfile;

  if (typeof tp === "string") {
    if (!(tp in PROFILES)) {
      throw new EnvError(
        `unknown trace_profile '${tp}'; known: ${Object.keys(PROFILES).sort()}`);
    }
    Object.assign(env, PROFILES[tp]);
  } else if (typeof tp === "object") {
    for (const [k, v] of Object.entries(tp)) {
      checkVar(String(k));
      env[String(k)] = scalar(String(k), v);
    }
  } else {
    throw new EnvError(`trace_profile must be string or object, got ${typeof tp}`);
  }

  for (const [k, v] of Object.entries(extraEnv)) {
    checkVar(String(k));
    env[String(k)] = scalar(String(k), v);
  }

  // ASYNC=0 恒默认；允许 extra_env 显式覆盖（长会话切异步）
  if (!("MOZ_DOM_TRACE_ASYNC" in extraEnv)) {
    env["MOZ_DOM_TRACE_ASYNC"] = AUTO_ENV["MOZ_DOM_TRACE_ASYNC"];
  } else {
    env["MOZ_DOM_TRACE_ASYNC"] = scalar(
      "MOZ_DOM_TRACE_ASYNC", extraEnv["MOZ_DOM_TRACE_ASYNC"]);
  }
  return env;
}

export function profileNames(): string[] {
  return Object.keys(PROFILES).sort();
}
