/** 崩溃清理验收（test_crash_cleanup.py 1:1 移植；真 chrome spawn）。
 *
 * 注意（对 Python 版的已知偏差）：TS 版会话级 run.jsonl 是否落盘取决于
 * chrome 端 trace_init 时机；断言面聚焦"无孤儿 + profile 删净"。
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { callToolSync } from "../src/server";
import { SessionManager } from "../src/session";
import { pgrepF, groupAlive } from "../src/chrome";
import { CHROME_BIN, needsChrome } from "./fixtures";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("ChromeSpawn: crash cleanup no orphans", { skip: !needsChrome }, () => {
  test("kill -9 chrome then cleanup_session leaves no orphans", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "t-crash-"));
    const mgr = new SessionManager(root);
    const r = await callToolSync(mgr, "browser_start", {
      url: "about:blank", trace_profile: "minimal", headless: true,
    });
    assert.ok(!("error" in r), JSON.stringify(r).slice(0, 300));
    const sc = r["structuredContent"] as Record<string, any>;
    const sid = sc["session_id"];
    const tr = sc["trace_root"];
    try {
      assert.ok(fs.statSync(path.join(tr, "profile")).isDirectory());

      // kill -9 chrome 主进程（模拟崩溃；进程组内 renderer 留下——但 renderer
      // 退出时机有竞态：主进程死后可能整组随之消失）
      const pid = sc["chrome_pid"] as number;
      process.kill(pid, "SIGKILL");
      await sleep(800);
      const groupWasAlive = groupAlive(pid);

      const r2 = await callToolSync(mgr, "cleanup_session", {
        session_id: sid, keep_trace: true, purge_profile: true,
      });
      const res = r2["structuredContent"] as Record<string, any>;
      if (groupWasAlive) {
        // 组仍活 → cleanup 走 kill_group 路径（killed_pids 非空）
        assert.ok(
          (res["killed_pids"] as number[]).length > 0,
          "process group should have been killed");
      } else {
        // 组已随主进程消亡 → killed_pids 空（无活可杀）
        assert.deepEqual(res["killed_pids"], []);
      }

      // 无孤儿：profile 路径关联进程清零（核心不变量，两种路径都必须满足）
      await sleep(500);
      assert.deepEqual(pgrepF(`user-data-dir=${tr}`), []);
      // profile 删净
      assert.ok(!fs.existsSync(path.join(tr, "profile")));
    } finally {
      await callToolSync(mgr, "cleanup_session", {
        session_id: sid, keep_trace: true, purge_profile: true,
      });
      for (const p of pgrepF(`user-data-dir=${tr}`)) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          /* 已退 */
        }
      }
    }
    void CHROME_BIN;
  });
});
