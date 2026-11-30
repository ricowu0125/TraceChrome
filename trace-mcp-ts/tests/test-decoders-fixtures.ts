/** 解码器对金标准夹具的字段集/键序断言（test_decoders_fixtures.py 1:1 移植）。 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import {
  M2R_MIX, M35, needsM2r, needsM35,
} from "./fixtures";
import * as jsonlDec from "../src/decoders/jsonl";
import { loadFile, pairSlots, parseHeader } from "../src/decoders/jsct";
import { FuncDict } from "../src/decoders/dict";
import { Tailer, collectLogFiles } from "../src/tailer";

// 键序抽取（raw 行扫描，跳过值内引号）——m2b_compare.py 风格
function extractKeys(line: string): string[] {
  const ks: string[] = [];
  let inS = false;
  let esc = false;
  let cur = "";
  let i = 0;
  const n = line.length;
  while (i < n) {
    const c = line[i];
    if (esc) {
      esc = false;
      cur += c;
      i += 1;
      continue;
    }
    if (c === "\\" && inS) {
      esc = true;
      cur += c;
      i += 1;
      continue;
    }
    if (c === '"') {
      if (!inS) {
        inS = true;
        cur = "";
      } else {
        inS = false;
        let j = i + 1;
        while (j < n && line[j] === " ") j += 1;
        if (j < n && line[j] === ":") ks.push(cur);
        cur = "";
      }
      i += 1;
      continue;
    }
    if (inS) cur += c;
    i += 1;
  }
  return ks;
}

// ---------------------------------------------------------------- m2r-mix
const GOLDEN_DOMTRACE_KEYS_PREFIX = ["seq", "ts", "pid", "origin_call_id", "type"];
const GOLDEN_FUN_CALL_KEYS = [
  "seq", "ts", "pid", "origin_call_id", "type", "kind",
  "func_id", "duration_us", "exception",
];
const GOLDEN_EVENT_KEYS_PREFIX = [
  "schemaVersion", "seq", "ts", "trace_run_id",
  "process_instance_id", "pid", "origin_call_id",
  "dispatch_id", "parent_dispatch_id",
  "execution_context_id", "parent_execution_context_id",
  "async_context_id", "session", "process_type", "type",
];

function readLines(p: string): string[] {
  return fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim().length > 0);
}

describe("m2r-mix golden fixtures", () => {
  test("files discovered", { skip: !needsM2r }, () => {
    assert.ok(fs.existsSync(path.join(M2R_MIX, "run.jsonl")));
    const cookies = collectLogFiles(M2R_MIX, "cookie");
    const storages = collectLogFiles(M2R_MIX, "storage");
    const events = collectLogFiles(M2R_MIX, "event");
    assert.equal(cookies.length, 1);
    assert.ok(cookies[0].includes("cookie"));
    assert.equal(storages.length, 1);
    assert.ok(storages[0].includes("storage"));
    assert.equal(events.length, 1);
    assert.ok(events[0].includes("event"));
  });

  test("cookie log cross-process pid", { skip: !needsM2r }, () => {
    const cookie = collectLogFiles(M2R_MIX, "cookie")[0];
    const event = collectLogFiles(M2R_MIX, "event")[0];
    const t = new Tailer(cookie);
    const pids = new Set(
      t.readRecords().filter((r) => r.record !== null).map((r) => r.record!["pid"]));
    assert.deepEqual([...pids], [235161]);
    const t2 = new Tailer(event);
    const epids = new Set(
      t2.readRecords().filter((r) => r.record !== null).map((r) => r.record!["pid"]));
    assert.deepEqual([...epids], [235256]);
    assert.notDeepEqual([...pids], [...epids]); // 跨进程多 log 实锤
  });

  test("cookie origin_call_id zero", { skip: !needsM2r }, () => {
    const cookie = collectLogFiles(M2R_MIX, "cookie")[0];
    const t = new Tailer(cookie);
    const recs = t.readRecords()
      .filter((r) => r.record !== null && r.record!["type"] !== "trace_init")
      .map((r) => r.record!);
    assert.ok(recs.length > 0);
    assert.ok(recs.every((r) => r["origin_call_id"] === 0));
  });

  test("cookie types and key order", { skip: !needsM2r }, () => {
    const cookie = collectLogFiles(M2R_MIX, "cookie")[0];
    const typesSeen = new Set<string>();
    for (const line of readLines(cookie)) {
      const rec = JSON.parse(line);
      if (rec["type"] === "trace_init") {
        assert.equal(rec["log"], "cookie");
        continue;
      }
      typesSeen.add(rec["type"]);
      const ks = extractKeys(line);
      assert.deepEqual(ks.slice(0, 7), [
        "seq", "ts", "pid", "session",
        "origin_call_id", "process_type", "type",
      ]);
    }
    assert.ok(["cookieSetAttempts", "cookieWrites"].every((x) => typesSeen.has(x)));
  });

  test("storage key order", { skip: !needsM2r }, () => {
    const storage = collectLogFiles(M2R_MIX, "storage")[0];
    let n = 0;
    for (const line of readLines(storage)) {
      const rec = JSON.parse(line);
      if (rec["type"] === "trace_init") continue;
      const ks = extractKeys(line);
      assert.deepEqual(ks.slice(0, 8), [
        "seq", "ts", "pid", "session",
        "origin_call_id", "process_type", "type", "storageType",
      ]);
      assert.ok(ks.includes("stack"));
      n += 1;
    }
    assert.equal(n, 3); // m2r_mix.html: ls1/ss1 setItem + ls1 getItem（实夹具 3 行）
  });

  test("event schema v2 prefix", { skip: !needsM2r }, () => {
    const event = collectLogFiles(M2R_MIX, "event")[0];
    let found = 0;
    for (const line of readLines(event)) {
      const rec = JSON.parse(line);
      if (rec["type"] === "trace_init") continue;
      const ks = extractKeys(line);
      for (let i = 0; i < GOLDEN_EVENT_KEYS_PREFIX.length; i++) {
        assert.equal(GOLDEN_EVENT_KEYS_PREFIX[i], ks[i]);
      }
      assert.equal(rec["schemaVersion"], 2);
      found += 1;
    }
    assert.equal(found, 2); // listener_add + listener_call
  });

  test("domtrace get/set shape", { skip: !needsM2r }, () => {
    const p = path.join(M2R_MIX, "run.jsonl");
    const t = new Tailer(p);
    const recs = t.readRecords()
      .filter((r) => r.record !== null && r.record!["type"] !== "trace_init")
      .map((r) => r.record!);
    assert.ok(recs.length > 0);
    for (const r of recs.slice(0, 50)) {
      const ks = Object.keys(r);
      assert.deepEqual(ks.slice(0, 5), GOLDEN_DOMTRACE_KEYS_PREFIX);
      assert.ok(["get", "set", "call"].includes(String(r["type"])));
      if (r["type"] === "get" || r["type"] === "set") {
        assert.ok("interface" in r);
        assert.ok("member" in r);
        assert.ok(Array.isArray(r["stack"]));
      }
    }
  });
});

// ------------------------------------------------------- m35-final-reg-nested
describe("m35 jscall golden fixture", () => {
  const jscallDir = path.join(M35, "jscall");

  test("bin header", { skip: !needsM35 }, () => {
    const p = path.join(jscallDir, "trace_jscall_process_756677.bin");
    const data = fs.readFileSync(p);
    const hdr = parseHeader(data);
    assert.ok(hdr !== null);
    assert.equal(hdr!.ver, 1);
    assert.equal(hdr!.ver16, 0x20);
    assert.ok([0x20, 756677].includes(hdr!.u32at8)); // 双形态兼容（§10.2）
    assert.equal(loadFile(p).slots.length, 544); // 设计文档 §10.3：544 槽
  });

  test("slots pairing", { skip: !needsM35 }, () => {
    const p = path.join(jscallDir, "trace_jscall_process_756677.bin");
    const { slots } = loadFile(p);
    const pr = pairSlots(slots);
    assert.ok(pr.paired.size > 200); // 绝大多数配对
    const entries = [...pr.paired.entries()].slice(0, 20);
    assert.ok(entries.length > 0);
    for (const [, [e, l]] of entries) {
      assert.equal(e.value, 0);
      assert.equal(e.status, 0);
      assert.ok(l.duration_us !== null);
      assert.ok(l.depth !== null && l.func_id !== null);
    }
  });

  test("fun_call rows out of order", { skip: !needsM35 }, () => {
    const p = path.join(jscallDir, "trace_jscall_process_756677.jsonl");
    const t = new Tailer(p);
    const recs = t.readRecords().filter((r) => r.record !== null).map((r) => r.record!);
    assert.equal(recs[0]["type"], "trace_init");
    const calls = recs.filter((r) => r["type"] === "call");
    assert.equal(calls.length, 272); // fun_call 行数
    // 实测乱序：seq5 先于 seq4——按 id 不按行序
    const seqs = calls.slice(0, 5).map((c) => c["seq"]);
    assert.deepEqual(seqs, [5, 4, 7, 8, 9]);
  });

  test("fun_call key order", { skip: !needsM35 }, () => {
    const p = path.join(jscallDir, "trace_jscall_process_756677.jsonl");
    for (const line of readLines(p)) {
      const rec = JSON.parse(line);
      if (rec["type"] === "trace_init") {
        assert.equal(rec["log"], "jscall");
        continue;
      }
      assert.deepEqual(extractKeys(line), GOLDEN_FUN_CALL_KEYS);
    }
  });

  test("dict", { skip: !needsM35 }, () => {
    const p = path.join(jscallDir, "trace_jscall_process_756677.dict.jsonl");
    const fd = new FuncDict(p);
    assert.ok(fd.length >= 1);
    const f1 = fd.get(1);
    assert.ok(f1 !== null);
    assert.equal(f1!.kind, "js");
    assert.ok(f1!.url.endsWith("m34b-nested.html"));
    assert.equal(f1!.line, 6);
    assert.equal(f1!.column, 8);
  });

  test("script source exists", { skip: !needsM35 }, () => {
    const files = fs.readdirSync(jscallDir)
      .filter((f) => f.startsWith("script_") && f.endsWith(".js"));
    assert.equal(files.length, 1);
    const src = fs.readFileSync(path.join(jscallDir, files[0]), "utf8");
    assert.ok(src.includes("function plain"));
  });

  test("bin/jsonl consistency", { skip: !needsM35 }, () => {
    const pBin = path.join(jscallDir, "trace_jscall_process_756677.bin");
    const { slots } = loadFile(pBin);
    const pr = pairSlots(slots);
    const binIds = new Set<number>([
      ...pr.paired.keys(), ...pr.orphanLeaves.keys(), ...pr.openEnters.keys(),
    ]);
    const pJsonl = path.join(jscallDir, "trace_jscall_process_756677.jsonl");
    const t = new Tailer(pJsonl);
    const jlIds = new Set<number>(
      t.readRecords()
        .filter((r) => r.record !== null && r.record!["type"] === "call")
        .map((r) => r.record!["seq"] as number));
    for (const id of jlIds) {
      assert.ok(binIds.has(id), `jsonl seq ${id} not in bin pairing`);
    }
  });
});

// jsonl 模块直测（TS 特有：正则快抽取 vs JSON.parse 一致性）
describe("jsonl fast extraction (TS-specific)", () => {
  test("fast_type/fast_pid/fast_seq match full parse", () => {
    const lines = [
      '{"type":"trace_init","trace_run_id":"x","pid":756677,"process_type":"parent"}',
      '{"seq":5,"ts":1793810445426,"pid":756677,"origin_call_id":4,"type":"call"}',
    ];
    for (const line of lines) {
      const rec = JSON.parse(line);
      assert.equal(jsonlDec.fastType(line), rec["type"]);
      assert.equal(jsonlDec.fastPid(line), rec["pid"]);
      if (rec["seq"] !== undefined) {
        assert.equal(jsonlDec.fastSeq(line), rec["seq"]);
      } else {
        assert.equal(jsonlDec.fastSeq(line), null);
      }
    }
  });

  test("summarize ts range + last_seq", () => {
    const lines = [
      '{"type":"trace_init","pid":1}',
      '{"seq":1,"ts":100,"pid":1,"type":"get"}',
      '{"seq":2,"ts":50,"pid":2,"type":"set"}',
      '{"seq":9,"ts":900,"pid":2,"type":"set"}',
      'invalid line',
    ];
    const s = jsonlDec.summarizeLines(lines);
    // Python 版 lines 计数含无效行（计数先于 fast_type）
    assert.equal(s.lines, 5);
    assert.equal(s.invalid_lines, 1);
    const entropy = jsonlDec.summarizeLines([
      '{"seq":1,"ts":10,"pid":3,"tid":4,"source":"Math.random","value":0.5}',
    ]);
    assert.equal(entropy.invalid_lines, 0);
    assert.equal(entropy.type_histogram.get("Math.random"), 1);
    assert.equal(jsonlDec.fastType(
      '{"seq":1,"type":"get","source":"not-the-type"}'), "get");
    assert.deepEqual(s.ts_range, [50, 900]);
    assert.equal(s.last_seq, 9);
    assert.deepEqual(s.pid_set, [1, 2]);
    assert.equal(jsonlDec.summaryBytes(lines), 162); // 逐行 utf8 字节 + 1
  });
});
