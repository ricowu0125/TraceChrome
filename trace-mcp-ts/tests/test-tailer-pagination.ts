/** tailer 游标 + 分页正确性（test_tailer_pagination.py 1:1 移植）。 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { Tailer } from "../src/tailer";
import { Session, SessionManager } from "../src/session";
import { getRecords } from "../src/tools/trace";
import { compactRecord, clampLimit } from "../src/tools/common";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t-tailer-"));
}

describe("Tailer", () => {
  test("read_lines incremental + partial line buffered", () => {
    const dir = tmpDir();
    const p = path.join(dir, "t.jsonl");
    fs.writeFileSync(p, Buffer.from('{"a":1}\n{"a":2}\n{"a":3')); // 尾部半行
    const t = new Tailer(p);
    const recs = t.readRecords();
    assert.equal(recs.length, 2);
    assert.ok(recs.every((r) => r.record !== null));
    assert.equal(t.cursor, 16); // 两行消费掉，半行 7 字节缓冲
    // 半行补完
    fs.appendFileSync(p, Buffer.from("}\n"));
    const recs2 = t.readRecords();
    assert.equal(recs2.length, 1);
    assert.deepEqual(recs2[0].record, { a: 3 });
    // 再无新数据
    assert.equal(t.readRecords().length, 0);
  });

  test("crlf stripped", () => {
    const dir = tmpDir();
    const p = path.join(dir, "t.jsonl");
    fs.writeFileSync(p, Buffer.from('{"a":1}\r\n{"a":2}\r\n'));
    const t = new Tailer(p);
    const recs = t.readRecords();
    assert.deepEqual(recs.map((r) => r.record), [{ a: 1 }, { a: 2 }]);
  });

  test("invalid json not fatal", () => {
    const dir = tmpDir();
    const p = path.join(dir, "t.jsonl");
    fs.writeFileSync(p, Buffer.from('not json\n{"a":1}\n'));
    const t = new Tailer(p);
    const recs = t.readRecords();
    assert.equal(recs.length, 2);
    assert.equal(recs[0].record, null);
    assert.ok(recs[1].record !== null);
  });

  test("rotation resets cursor", () => {
    const dir = tmpDir();
    const p = path.join(dir, "t.jsonl");
    fs.writeFileSync(p, Buffer.from('{"a":1}\n'));
    const t = new Tailer(p);
    t.readRecords();
    // 截断到 0（size < offset）→ 游标重置；新内容重新消费
    fs.truncateSync(p, 0);
    assert.equal(t.readRecords().length, 0);
    fs.appendFileSync(p, Buffer.from('{"b":9}\n{"c":7}\n'));
    const recs = t.readRecords();
    assert.deepEqual(recs.map((r) => r.record), [{ b: 9 }, { c: 7 }]);
    // 写中途截断（文件变小于游标）→ 同样重置
    const fd = fs.openSync(p, "r+");
    fs.ftruncateSync(fd, 8);
    fs.closeSync(fd);
    const recs2 = t.readRecords();
    assert.deepEqual(recs2.map((r) => r.record), [{ b: 9 }]);
  });

  test("slot incremental: header + half slot buffered", () => {
    const dir = tmpDir();
    const hdr = Buffer.alloc(16);
    hdr.write("JSCT", 0, "latin1");
    hdr.writeUInt16LE(1, 4);
    hdr.writeUInt16LE(0x20, 6);
    hdr.writeUInt32LE(0x20, 8);
    hdr.writeUInt32LE(0, 12);
    const slot = Buffer.alloc(16);
    slot.writeUInt32LE(1, 0);
    const p = path.join(dir, "t.bin");
    fs.writeFileSync(p, Buffer.concat([hdr, slot.subarray(0, 9)])); // 头 + 半槽
    const t = new Tailer(p);
    assert.deepEqual(t.readSlots(16), []);
    fs.appendFileSync(p, slot.subarray(9));
    const slots = t.readSlots(16);
    assert.equal(slots.length, 1);
    assert.ok(slot.equals(slots[0]));
    // 头未齐场景
    const p2 = path.join(dir, "t2.bin");
    fs.writeFileSync(p2, hdr.subarray(0, 10));
    const t2 = new Tailer(p2);
    assert.deepEqual(t2.readSlots(16), []);
    fs.writeFileSync(p2, Buffer.concat([hdr, slot, slot])); // 整文件重写
    assert.equal(t2.readSlots(16).length, 2);
  });

  test("snapshot drops partial tail", () => {
    const dir = tmpDir();
    const p = path.join(dir, "t.jsonl");
    fs.writeFileSync(p, Buffer.from('{"a":1}\n{"a":2}\n{"a":3'));
    const t = new Tailer(p);
    assert.deepEqual(t.snapshotLines(), ['{"a":1}', '{"a":2}']);
  });
});

// ------------------------------------------------------- 分页（10 万行）
describe("cursor pagination 100k", () => {
  test("get_records pages in order with no skips/dupes", async () => {
    const dir = tmpDir();
    const big = path.join(dir, "big.jsonl");
    const rows: string[] = [];
    for (let i = 0; i < 100000; i++) {
      rows.push(JSON.stringify({
        seq: i, type: i % 2 ? "set" : "get", pid: 1, value: "x".repeat(10),
      }));
    }
    fs.writeFileSync(big, rows.join("\n") + "\n");
    fs.mkdirSync(path.join(dir, "sess"), { recursive: true });
    const root = path.join(dir, "sess");
    fs.renameSync(big, path.join(root, "run.jsonl"));

    class FakeMgr {
      get(): Session {
        return sess;
      }
    }
    const sess = { session_id: "pg", trace_root: root } as Session;
    const mgr = new FakeMgr() as unknown as SessionManager;

    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    const PAGE = 500; // 硬上限（limit=1000 被夹到 500）
    while (true) {
      const args: Record<string, unknown> = {
        log: "domtrace", limit: 1000,
        filters: { type: ["get"] }, mode: "raw",
      };
      if (cursor) args["cursor"] = cursor;
      const res = await getRecords(args as never, mgr);
      const sc = res["structuredContent"] as Record<string, any>;
      for (const r of sc["records"] as Array<{ seq: number }>) seen.push(r["seq"]);
      pages += 1;
      cursor = sc["next_cursor"];
      if (!cursor) break;
      assert.ok(pages < 200);
    }
    const expected: number[] = [];
    for (let i = 0; i < 100000; i += 2) expected.push(i);
    assert.deepEqual(seen, expected); // 顺序 + 无缺漏 + 无重复
    assert.equal(pages, Math.ceil(expected.length / PAGE));
  });
});

describe("compact + limit", () => {
  test("compact truncation", () => {
    const rec = {
      seq: 1, type: "get", value: "v".repeat(300),
      stack: [
        { func: "a", file: "f", line: 1, col: 1 },
        { func: "b", file: "g", line: 2, col: 2 },
      ],
    };
    const c = compactRecord(rec, "run.jsonl", 42);
    assert.ok(String(c["value"]).length < 100);
    assert.ok(String(c["value"]).includes("…"));
    assert.equal((c["stack"] as unknown[]).length, 1);
    assert.equal(c["_file"], "run.jsonl");
    assert.equal(c["_offset"], 42);
    assert.equal(rec["value"], "v".repeat(300)); // 原记录不被改写
  });

  test("limit hard cap", () => {
    assert.equal(clampLimit(null), 50);
    assert.equal(clampLimit(0), 50);
    assert.equal(clampLimit(10000), 500);
    assert.equal(clampLimit(10), 10);
  });
});
