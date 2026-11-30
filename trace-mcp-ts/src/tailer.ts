/** 文件 tailer（设计文档 §7.2）——Python 版 1:1 移植。
 *
 * 每 (session, 文件) 维护字节游标：tail -f 语义（只消费完整行 / 完整 16B 槽，
 * 半行缓冲到文件增长）；快照模式全量扫描。Node 侧用 fs.statSync 轮询
 * （poll 语义与 Python 相同；fs.watch 事件在 NFS/容器下不可靠，故意不用）。
 *
 * JSONL 行协议：\n 分帧；无 \n 结尾的尾部半行进 pending；\r\n 剥 \r；
 * 无效 JSON 行 record=null（不中断流）。
 * bin 槽协议：头部 skip；只消费整 16B 槽；半槽缓冲。
 *
 * 记账：state.offset = 已消费字节绝对值；pending 是
 * [offset-len(pending), offset) 区间的未成帧字节。
 */
import * as fs from "fs";
import * as path from "path";

export const POLL_INTERVAL_S = 0.5;

export interface JsonlRecord {
  offset: number; // 行起始字节偏移（溯源 _file/_offset 用）
  line: string;
  record: Record<string, unknown> | null;
}

export function recordValid(r: JsonlRecord): boolean {
  return r.record !== null;
}

interface FileState {
  path: string;
  inode: number;
  offset: number; // 已消费字节（绝对）
  pending: Buffer; // 未成帧字节（文件内 offset 起）
}

function reset(st: FileState): void {
  st.offset = 0;
  st.pending = Buffer.alloc(0);
}

export class Tailer {
  readonly path: string;
  private _state: FileState | null = null;

  constructor(path: string) {
    this.path = path;
  }

  exists(): boolean {
    return fs.existsSync(this.path);
  }

  size(): number {
    try {
      return fs.statSync(this.path).size;
    } catch {
      return 0;
    }
  }

  get cursor(): number {
    return this._state ? this._state.offset : 0;
  }

  private _ensure(): FileState | null {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.path);
    } catch {
      this._state = null; // 文件消失：状态丢弃（重建即重新消费）
      return null;
    }
    if (this._state === null) {
      this._state = { path: this.path, inode: st.ino, offset: 0, pending: Buffer.alloc(0) };
    } else {
      // 轮换/截断检测：inode 变化或文件变小于游标 → 重置
      // （pending 属于"文件内游标之后的字节"——用 offset+len(pending) 判尺寸）
      const consumed = this._state.offset + this._state.pending.length;
      if (st.ino !== this._state.inode || st.size < consumed) {
        this._state.inode = st.ino;
        reset(this._state);
      }
    }
    return this._state;
  }

  private _readNewBytes(maxBytes?: number): { buf: Buffer; base: number } {
    /** 读游标后的新字节。buf 从绝对 base 起（pending 在头部）。 */
    const st = this._ensure();
    if (st === null) {
      return { buf: Buffer.alloc(0), base: 0 };
    }
    const fd = fs.openSync(this.path, "r");
    try {
      let avail = Math.max(0, fs.fstatSync(fd).size - st.offset - st.pending.length);
      if (typeof maxBytes === "number" && maxBytes > 0 && avail > maxBytes) {
        avail = maxBytes;
      }
      const newly = Buffer.alloc(avail);
      if (newly.length > 0) {
        fs.readSync(fd, newly, 0, newly.length, st.offset + st.pending.length);
      }
      return { buf: Buffer.concat([st.pending, newly]), base: st.offset };
    } finally {
      fs.closeSync(fd);
    }
  }

  // ---- jsonl 增量 ----------------------------------------------------
  readLines(opts?: { maxBytes?: number }): Array<[number, string]> {
    /** 从游标读全部完整新行；半行留缓冲。返回 [(行起始绝对偏移, 行文本)]。 */
    const st = this._ensure();
    if (st === null) return [];
    const { buf, base } = this._readNewBytes(opts?.maxBytes);
    return this._frameLines(buf, base, st);
  }

  private _frameLines(buf: Buffer, base: number, st: FileState): Array<[number, string]> {
    const out: Array<[number, string]> = [];
    let start = 0;
    while (true) {
      const nl = buf.indexOf(0x0a, start); // \n
      if (nl < 0) break;
      let end = nl;
      if (end > start && buf[end - 1] === 0x0d) end--; // 剥 \r
      out.push([base + start, buf.toString("utf8", start, end)]);
      start = nl + 1;
    }
    st.offset = base + start;
    st.pending = buf.subarray(start);
    return out;
  }

  readRecords(opts?: { maxBytes?: number }): JsonlRecord[] {
    const out: JsonlRecord[] = [];
    for (const [off, line] of this.readLines(opts)) {
      if (!line) continue;
      let rec: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(line);
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          rec = parsed as Record<string, unknown>;
        }
      } catch {
        rec = null;
      }
      out.push({ offset: off, line, record: rec });
    }
    return out;
  }

  // ---- bin 槽增量 -------------------------------------------------------
  readSlots(headerSize: number, slotSize = 16): Buffer[] {
    /** 读完整 16B 槽增量；头部未齐/半槽缓冲。 */
    const r = this._readNewBytes();
    let buf = r.buf;
    let base = r.base;
    const st = this._state;
    if (st === null) return [];
    if (base < headerSize) {
      // 头部尚未跳过
      const have = headerSize - base; // 还差多少头字节
      if (buf.length < have) {
        st.pending = Buffer.from(buf); // 等头齐
        return [];
      }
      // 跳头：从头后重读
      st.offset = headerSize;
      st.pending = Buffer.alloc(0);
      const fd = fs.openSync(this.path, "r");
      try {
        const size = Math.max(0, fs.fstatSync(fd).size - headerSize);
        buf = Buffer.alloc(size);
        if (size > 0) fs.readSync(fd, buf, 0, size, headerSize);
      } finally {
        fs.closeSync(fd);
      }
      base = headerSize;
    }
    const nFull = Math.floor(buf.length / slotSize);
    const slots: Buffer[] = [];
    for (let i = 0; i < nFull; i++) {
      slots.push(Buffer.from(buf.subarray(i * slotSize, (i + 1) * slotSize)));
    }
    const consumed = nFull * slotSize;
    st.offset = base + consumed;
    st.pending = Buffer.from(buf.subarray(consumed));
    return slots;
  }

  // ---- 快照模式 ---------------------------------------------------------
  snapshotLines(): string[] {
    /** 全量扫描所有完整行（不动游标；尾部半行丢弃）。 */
    let data: Buffer;
    try {
      data = fs.readFileSync(this.path);
    } catch {
      return [];
    }
    const cut = lastIndexOf(data, 0x0a);
    if (cut < 0) return []; // 连一行完整的都没有
    return frameSnapshotLines(data.subarray(0, cut));
  }

  /** 静态辅助：buffer 按行分帧后剥 \r 解 utf-8（replace 容错语义）。 */
}

function lastIndexOf(data: Buffer, byte: number): number {
  return data.lastIndexOf(byte);
}

function frameSnapshotLines(data: Buffer): string[] {
  const lines: string[] = [];
  let start = 0;
  while (start <= data.length) {
    let end = data.indexOf(0x0a, start);
    if (end < 0) {
      if (start < data.length) {
        let e2 = data.length;
        if (e2 > start && data[e2 - 1] === 0x0d) e2--;
        lines.push(data.toString("utf8", start, e2));
      }
      break;
    }
    let e = end;
    if (e > start && data[e - 1] === 0x0d) e--;
    lines.push(data.toString("utf8", start, e));
    start = end + 1;
  }
  return lines;
}

/** 目录轮询辅助：rf.openDir 保证目录存在后列一层文件名。 */
export class DirWatcher {
  /** 目录轮询：发现匹配 pattern 的新文件（Python glob 语义）。 */
  root: string;
  pattern: string;
  private _seen: Map<string, number>;

  constructor(root: string, pattern: string) {
    this.root = root;
    this.pattern = pattern;
    this._seen = new Map();
  }

  poll(): string[] {
    /** 返回新增文件列表（并记录当前大小）。 */
    const found = new Map<string, number>();
    for (const p of globSync(path.join(this.root, this.pattern))) {
      try {
        found.set(p, fs.statSync(p).size);
      } catch {
        continue;
      }
    }
    const newFiles: string[] = [];
    for (const p of found.keys()) {
      if (!this._seen.has(p)) newFiles.push(p);
    }
    this._seen = found;
    return newFiles;
  }

  get seen(): Map<string, number> {
    return new Map(this._seen);
  }
}

/** 最小 glob：<dir>/<fixed-prefix>*<suffix>。Python 仓库只用这一种 pattern。
 * 注意 path.dirname 会剥尾斜杠（"/a/jscall/" → "/a"），故手动定位 star 所在
 * 段的目录边界（最后一个 "/"）。 */
export function globSync(pattern: string): string[] {
  const out: string[] = [];
  const starIdx = pattern.indexOf("*");
  if (starIdx < 0) {
    return fs.existsSync(pattern) ? [pattern] : [];
  }
  const lastSlash = pattern.lastIndexOf("/", starIdx);
  const dir = lastSlash <= 0 ? "/" : pattern.slice(0, lastSlash);
  const rest = pattern.slice(lastSlash + 1); // star 段及之后
  const restStar = rest.indexOf("*");
  const prefix = rest.slice(0, restStar);
  const suffix = rest.slice(restStar + 1);
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    if (name.startsWith(prefix) && name.endsWith(suffix)) {
      out.push(path.join(dir, name));
    }
  }
  return out.sort();
}

export function pidFromFilename(p: string, mod: string): number | null {
  /** trace_<mod>_process_<pid>.jsonl → pid（身份以文件名 pid 为准，§3.2）。 */
  const base = path.basename(p);
  const prefix = `trace_${mod}_process_`;
  if (!base.startsWith(prefix) || !base.endsWith(".jsonl")) {
    return null;
  }
  const mid = base.slice(prefix.length, base.length - ".jsonl".length);
  if (!/^\d+$/.test(mid)) return null;
  return parseInt(mid, 10);
}

export function collectLogFiles(traceRoot: string, mod: string): string[] {
  /** 按模块收集 <trace_root>/<mod>/trace_<mod>_process_<pid>.jsonl。 */
  const d = path.join(traceRoot, mod);
  let st: fs.Stats;
  try {
    st = fs.statSync(d);
    if (!st.isDirectory()) return [];
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const p of globSync(path.join(d, `trace_${mod}_process_*.jsonl`))) {
    if (p.endsWith(".dict.jsonl")) continue;
    if (pidFromFilename(p, mod) !== null) out.push(p);
  }
  return out.sort();
}
