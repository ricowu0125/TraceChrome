/** wasm log 简版（设计文档 §4.2 get_wasm）——Python 版 1:1 移植。 */
import * as fs from "fs";
import * as path from "path";
import { Tailer, globSync } from "../tailer";
import {
  ToolError, clampLimit, decodeCursor, encodeCursor, makeResult, tool,
} from "./common";
import { getMgr, sessionOf } from "./control";

type Args = Record<string, any>;
type Rec = Record<string, unknown>;

tool(
  "get_wasm",
  "wasm modules / records. MCP-1: raw jsonl passthrough from wasm/ dir " +
  "(modules + trace rows); full insn/call decoding lands MCP-2/3.",
  {
    type: "object",
    properties: {
      session_id: { type: "string" },
      sha256: { type: "string" },
      what: {
        type: "string",
        enum: ["modules", "meta", "insns", "calls"],
        default: "modules",
      },
      cursor: { type: "string" },
      limit: { type: "integer", default: 50 },
    },
  },
)(function getWasm(this: void, args: Args, mgr?: any): Rec {
  const s = sessionOf(args, mgr || getMgr());
  const what = args["what"] !== undefined && args["what"] !== null ? args["what"] : "modules";
  const wasmDir = path.join(s.trace_root, "wasm");
  if (!fs.existsSync(wasmDir) || !fs.statSync(wasmDir).isDirectory()) {
    throw new ToolError(
      `no wasm dir under ${s.trace_root} (profile=wasm? MOZ_DOM_WASM_DUMP=1?)`);
  }
  if (what === "modules") {
    let mods: Rec[] = [];
    for (const p of globSync(path.join(wasmDir, "wasm_*.wasm")).sort()) {
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      mods.push({
        file: p,
        bytes: st.size,
        sha256: path.basename(p).replace(/^wasm_/, "").split("_")[0],
      });
    }
    if (args["sha256"]) {
      mods = mods.filter((m) => String(m["sha256"]).includes(args["sha256"]));
    }
    return makeResult({ session_id: s.session_id, modules: mods });
  }
  // meta/insns/calls：trace jsonl 行透传（按 type 过滤）
  const limit = clampLimit(args["limit"]);
  const cur = args["cursor"] ? decodeCursor(args["cursor"]) as Rec : {};
  const skip = (cur["skip"] as number) || 0;
  const typeWant: Record<string, string> = {
    meta: "wasm_meta", insns: "wasm_insn", calls: "wasm_call",
  }[what as string] as unknown as Record<string, string>;
  const rows: Rec[] = [];
  for (const p of globSync(path.join(wasmDir, "trace_wasm_process_*.jsonl")).sort()) {
    const t = new Tailer(p);
    for (const jr of t.readRecords()) {
      const rec = jr.record;
      if (rec === null || rec["type"] === "trace_init") continue;
      if (typeWant && rec["type"] !== typeWant) continue;
      if (args["sha256"] && !JSON.stringify(rec).includes(args["sha256"])) continue;
      rows.push(rec);
    }
  }
  const page = rows.slice(skip, skip + limit);
  const nextCursor = skip + limit < rows.length
    ? encodeCursor({ skip: skip + limit, log: "wasm" })
    : null;
  return makeResult({
    session_id: s.session_id, what, records: page,
    total: rows.length, next_cursor: nextCursor,
    note: "MCP-1: raw jsonl rows; full slot decoding in MCP-2/3",
  });
});
