/** dict.jsonl 解码器（契约 §6.5）——Python 版 1:1 移植。
 * func_id → {kind,name,url,line,column,key}。无 seq 头；懒加载 + 追加侦测。
 */
import * as fs from "fs";
import * as path from "path";

export interface FuncInfo {
  func_id: number;
  kind: string;
  name: string;
  url: string;
  line: number;
  column: number;
  key: string;
}

export function funcInfoToDict(fi: FuncInfo): Record<string, unknown> {
  return {
    func_id: fi.func_id,
    kind: fi.kind,
    name: fi.name,
    url: fi.url,
    line: fi.line,
    column: fi.column,
  };
}

export class FuncDict {
  /** 单 pid 的 dict.jsonl 表（字节游标追加侦测）。 */
  readonly path: string;
  private _funcs = new Map<number, FuncInfo>();
  private _consumed = 0;
  private _evalEnriched = false;

  constructor(p: string) {
    this.path = p;
    this._load();
  }

  private _enrichEvalUrls(): void {
    if (this._evalEnriched) return;
    let hasEmptyUrl = false;
    for (const fi of this._funcs.values()) {
      if (fi.kind === "js" && !fi.url) {
        hasEmptyUrl = true;
        break;
      }
    }
    if (!hasEmptyUrl) return;
    const jsonlPath = this.path.endsWith(".dict.jsonl")
      ? this.path.slice(0, -".dict.jsonl".length) + ".jsonl"
      : null;
    if (!jsonlPath || !fs.existsSync(jsonlPath)) return;
    this._evalEnriched = true;
    try {
      const content = fs.readFileSync(jsonlPath, "utf8");
      const evalBySeq = new Map<number, string>();
      const funcToEvalUrl = new Map<number, string>();
      let start = 0;
      while (start < content.length) {
        const nl = content.indexOf("\n", start);
        const line = (nl < 0 ? content.slice(start) : content.slice(start, nl)).trim();
        start = nl < 0 ? content.length : nl + 1;
        if (!line || (!line.includes('"eval_call"') && !line.includes('"func_id"'))) continue;
        try {
          const rec = JSON.parse(line) as Record<string, unknown>;
          const seq = toInt(rec["seq"]);
          if (seq === null) continue;
          if (rec["type"] === "eval_call" && typeof rec["sha256"] === "string" && rec["sha256"].length === 64) {
            const rawLen = toInt(rec["raw_length"]) ?? 0;
            evalBySeq.set(seq, `eval_${rec["sha256"]}_${rawLen}.js`);
          } else if (rec["type"] === "call") {
            const fid = toInt(rec["func_id"]);
            const evUrl = evalBySeq.get(seq);
            if (fid && evUrl && !funcToEvalUrl.has(fid)) {
              funcToEvalUrl.set(fid, evUrl);
            }
          }
        } catch {
          continue;
        }
      }
      for (const [fid, evUrl] of funcToEvalUrl) {
        const fi = this._funcs.get(fid);
        if (fi && !fi.url) {
          fi.url = evUrl;
        }
      }
    } catch {
      /* 忽略补充失败 */
    }
  }

  private _load(): void {
    if (!fs.existsSync(this.path)) return;
    const fd = fs.openSync(this.path, "r");
    let data: Buffer;
    try {
      const size = fs.fstatSync(fd).size;
      data = Buffer.alloc(Math.max(0, size - this._consumed));
      if (data.length > 0) fs.readSync(fd, data, 0, data.length, this._consumed);
    } finally {
      fs.closeSync(fd);
    }
    if (data.length === 0) return;
    const cut = data.lastIndexOf(0x0a);
    if (cut < 0) return; // 半行丢弃（下次再读）
    for (const raw of splitLines(data.subarray(0, cut))) {
      const line = raw.trim();
      if (!line) continue;
      let rec: unknown;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec !== null && typeof rec === "object" && !Array.isArray(rec)) {
        const r = rec as Record<string, unknown>;
        if ("func_id" in r) {
          const fid = toInt(r["func_id"]) || 0;
          this._funcs.set(fid, {
            func_id: fid,
            kind: String(r["kind"] ?? ""),
            name: String(r["name"] ?? ""),
            url: String(r["url"] ?? ""),
            line: toInt(r["line"]) || 0,
            column: toInt(r["column"]) || 0,
            key: String(r["key"] ?? ""),
          });
        }
      }
    }
    this._consumed += cut + 1;
    this._evalEnriched = false;
    this._enrichEvalUrls();
  }

  refresh(): void {
    try {
      if (fs.existsSync(this.path) && fs.statSync(this.path).size > this._consumed) {
        this._load();
      }
    } catch {
      /* 文件竞争：忽略 */
    }
  }

  get(funcId: number): FuncInfo | null {
    this.refresh();
    return this._funcs.get(funcId) || null;
  }

  all(): FuncInfo[] {
    this.refresh();
    return [...this._funcs.keys()].sort((a, b) => a - b).map((k) => this._funcs.get(k)!);
  }

  get length(): number {
    this.refresh();
    return this._funcs.size;
  }
}

function toInt(v: unknown): number | null {
  if (typeof v === "number") return v;
  if (typeof v === "string" && v !== "" && /^-?\d+$/.test(v)) return parseInt(v, 10);
  return null;
}

function splitLines(data: Buffer): string[] {
  const out: string[] = [];
  let start = 0;
  while (start < data.length) {
    const nl = data.indexOf(0x0a, start);
    if (nl < 0) {
      out.push(data.toString("utf8", start));
      break;
    }
    out.push(data.toString("utf8", start, nl));
    start = nl + 1;
  }
  return out;
}

export function findScriptFile(jscallDir: string, func: FuncInfo): string | null {
  /** dict → script_<sha>_<len>.js / eval_<sha>_<len>.js 匹配：
   *  1) url 直接是文件名或含 64 位 sha256 时精准命中；
   *  2) 唯一 script_*.js 时直接命中；多候选 None。 */
  let st: fs.Stats;
  try {
    st = fs.statSync(jscallDir);
    if (!st.isDirectory()) return null;
  } catch {
    return null;
  }
  const allEntries = fs.readdirSync(jscallDir);
  if (func && func.url) {
    const base = path.basename(func.url);
    if ((base.startsWith("eval_") || base.startsWith("script_")) && base.endsWith(".js")) {
      if (allEntries.includes(base)) {
        return path.join(jscallDir, base);
      }
    }
    const shaMatch = func.url.match(/([0-9a-f]{64})/i);
    if (shaMatch) {
      const sha = shaMatch[1].toLowerCase();
      const hit = allEntries.find(
        (f) => (f.startsWith(`eval_${sha}_`) || f.startsWith(`script_${sha}_`)) && f.endsWith(".js"),
      );
      if (hit) return path.join(jscallDir, hit);
    }
  }
  const candidates = allEntries.filter((f) => f.startsWith("script_") && f.endsWith(".js"));
  if (candidates.length === 1) {
    return path.join(jscallDir, candidates[0]);
  }
  return null;
}
