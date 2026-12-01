/** jsonl 解码器（设计文档 §3.2 + §4.2）——Python 版 1:1 移植。
 *
 * trace_init 行（无 seq）→ 会话边界（get_summary 不计入记录统计）；
 * 记录行按 "type" 分发；type/pid 快速抽取用正则级扫描（大文件不全量 JSON parse）。
 */
const TYPE_RE = /"type"\s*:\s*"([^"]*)"/;
const SOURCE_RE = /"source"\s*:\s*"([^"]*)"/;
const PID_RE = /"pid"\s*:\s*(\d+)/;
const SEQ_RE = /"seq"\s*:\s*(\d+)/;
const TS_RE = /"ts"\s*:\s*(\d+)/;

export const TRACE_INIT = "trace_init";

export function fastType(line: string): string | null {
  const m = TYPE_RE.exec(line);
  if (m) return m[1];
  // entropy 行没有 type，分类字段是 source。没有 type 时用 source，
  // 避免整份熵日志都被算成 invalid_lines。
  const s = SOURCE_RE.exec(line);
  return s ? s[1] : null;
}

export function fastPid(line: string): number | null {
  const m = PID_RE.exec(line);
  return m ? parseInt(m[1], 10) : null;
}

export function fastSeq(line: string): number | null {
  const m = SEQ_RE.exec(line);
  return m ? parseInt(m[1], 10) : null;
}

export function parseLine(line: string): Record<string, unknown> | null {
  try {
    const rec = JSON.parse(line);
    if (rec !== null && typeof rec === "object" && !Array.isArray(rec)) {
      return rec as Record<string, unknown>;
    }
    return null;
  } catch {
    // 内核旧版本把超长字符串的 "..." 拼在闭合引号外面，整行 JSON.parse 失败。
    if (line.includes('"...')) {
      try {
        const fixed = line.replace(/"\.\.\.(?=[,}])/g, '..."');
        const rec = JSON.parse(fixed);
        if (rec !== null && typeof rec === "object" && !Array.isArray(rec)) {
          return rec as Record<string, unknown>;
        }
      } catch {
        /* ignore */
      }
    }
    return null;
  }
}

export interface LogSummary {
  lines: number;
  invalid_lines: number;
  type_histogram: Map<string, number>;
  pid_set: number[];
  ts_range: number[] | null; // [min_ts, max_ts]
  last_seq: number | null;
  files: Array<{ path: string }>;
}

function emptySummary(): LogSummary {
  return {
    lines: 0,
    invalid_lines: 0,
    type_histogram: new Map(),
    pid_set: [],
    ts_range: null,
    last_seq: null,
    files: [],
  };
}

export function summarizeLines(lines: string[], p?: string): LogSummary {
  /** 对一组行做摘要（正则级快抽取）。bytes 字段由调用方按行 UTF-8 长度+1 求和。 */
  const s = emptySummary();
  const pids = new Map<number, null>();
  let tsMin: number | null = null;
  let tsMax: number | null = null;
  for (const line of lines) {
    if (!line) continue;
    s.lines++; // Python 版：计数先于 fast_type（invalid 行也计入 lines）
    const t = fastType(line);
    if (t === null) {
      s.invalid_lines++;
      continue;
    }
    s.type_histogram.set(t, (s.type_histogram.get(t) || 0) + 1);
    const pid = fastPid(line);
    if (pid !== null) pids.set(pid, null);
    if (t !== TRACE_INIT) {
      const m = TS_RE.exec(line);
      if (m) {
        const ts = parseInt(m[1], 10);
        tsMin = tsMin === null ? ts : Math.min(tsMin, ts);
        tsMax = tsMax === null ? ts : Math.max(tsMax, ts);
      }
      const seq = fastSeq(line);
      if (seq !== null && (s.last_seq === null || seq > s.last_seq)) {
        s.last_seq = seq;
      }
    }
  }
  s.pid_set = [...pids.keys()].sort((a, b) => a - b);
  if (tsMin !== null) s.ts_range = [tsMin, tsMax as number];
  if (p) s.files = [{ path: p }];
  return s;
}

export function summaryBytes(lines: string[]): number {
  /** Python: len(line.encode("utf-8","replace")) + 1 —— 逐行字节计数。 */
  let total = 0;
  for (const line of lines) {
    if (!line) continue;
    total += byteLengthUtf8(line) + 1;
  }
  return total;
}

function byteLengthUtf8(str: string): number {
  // surrogate pairs → 4 字节；其余 BMP 1~3 字节（W 非起始 calc 与 UTF-8 一致）
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    n += w(str.charCodeAt(i), i, str);
    if (i + 1 < str.length && isHighSurrogate(str.charCodeAt(i)) && isLowSurrogate(str.charCodeAt(i + 1))) {
      i++;
    }
  }
  return n;
}

function isHighSurrogate(c: number): boolean { return c >= 0xd800 && c <= 0xdbff; }
function isLowSurrogate(c: number): boolean { return c >= 0xdc00 && c <= 0xdfff; }
function w(c: number, _i: number, _s: string): number {
  if (c < 0x80) return 1;
  if (c < 0x800) return 2;
  if (isHighSurrogate(c) || isLowSurrogate(c)) return 3;
  return 3;
}

export interface CallStats {
  total_calls: number;
  root_calls: number;
  exceptions: number;
  slowest: Array<{
    call_id: unknown;
    duration_us: unknown;
    func_id: unknown;
    kind: unknown;
  }>;
}

export function callStatsFromLines(lines: string[]): CallStats {
  /** jscall fun_call 行统计：根数（origin_call_id 无指向）+ 总数 + 最慢 N + 异常数。 */
  const calls: Array<Record<string, unknown>> = [];
  let exceptions = 0;
  for (const line of lines) {
    const rec = parseLine(line);
    if (!rec || rec["type"] !== "call") continue;
    calls.push(rec);
    if (rec["exception"]) exceptions++;
  }
  const ids = new Set(calls.map((c) => c["seq"]));
  const roots = calls.filter((c) => !ids.has(c["origin_call_id"] as number | undefined));
  const sorted = [...calls].sort(
    (a, b) => ((b["duration_us"] as number) || 0) - ((a["duration_us"] as number) || 0));
  const slowest = sorted.slice(0, 5).map((c) => ({
    call_id: c["seq"],
    duration_us: c["duration_us"],
    func_id: c["func_id"],
    kind: c["kind"],
  }));
  return {
    total_calls: calls.length,
    root_calls: roots.length,
    exceptions,
    slowest,
  };
}
