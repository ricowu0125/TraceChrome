/** e2e（e2e_mcp2.py 翻译）：TS 版起 chrome（jscall profile）→ 导航 →
 * 取记录 → 调用树 → 干净退出。 */
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import { callToolSync } from "../src/server";
import { SessionManager } from "../src/session";
import { CHROME_BIN, needsChrome } from "../tests/fixtures";

interface Check { check: string; ok: boolean; detail: string }

const E2E_ROOT = process.env.TRACE_MCP_TS_ROOT || "/tmp/trace-mcp-ts-e2e";
const PAGE = "file:///data/trace/e2e/m34b-nested.html";

function pgrep(pattern: string): string {
  /** pgrep -f 会匹配到包含 pattern 的任意命令行——包括本 e2e 脚本自己派生的
   * shell（其命令行含 trace_root 路径）。只认 chrome 二进制的进程。 */
  try {
    const pids = cp.execSync(
      `pgrep -f ${JSON.stringify(pattern)}`, { encoding: "utf8" }).trim();
    const out: string[] = [];
    for (const pid of pids.split("\n").filter(Boolean)) {
      try {
        const comm = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
        if (comm === "chrome" || comm.startsWith("chrome")) out.push(pid);
      } catch {
        /* 进程已退 */
      }
    }
    return out.join("\n");
  } catch {
    return "";
  }
}

async function main(): Promise<number> {
  const checks: Check[] = [];
  const check = (name: string, cond: boolean, detail = ""): boolean => {
    checks.push({ check: name, ok: cond, detail });
    console.log(`${cond ? "PASS" : "FAIL"}  ${name}` + (detail ? `  [${detail}]` : ""));
    return cond;
  };
  const call = async (mgr: SessionManager, name: string, args: Record<string, unknown>) => {
    const res = await callToolSync(mgr, name, args);
    if ("error" in res) console.log(`!! tool ${name} error: ${res["error"]}`);
    return res;
  };
  const finish = async (rc: number, mgr: SessionManager): Promise<number> => {
    for (const s of [...mgr.sessions.values()]) {
      if (s.state === "running" || s.state === "launching") {
        await call(mgr, "browser_stop", { session_id: s.session_id, grace_ms: 1000 });
      }
    }
    const ok = checks.filter((c) => c.ok).length;
    console.log(`\n===== TS MCP-2 e2e: ${ok}/${checks.length} checks passed =====`);
    const out = path.join(__dirname, "e2e-mcp2.out.json");
    fs.writeFileSync(out, JSON.stringify(
      { checks, passed: ok, total: checks.length }, null, 1), "utf8");
    console.log(`results → ${out}`);
    return ok === checks.length ? rc : 1;
  };

  if (!needsChrome) {
    console.log("SKIP: chrome binary not available");
    return 0;
  }

  fs.mkdirSync(E2E_ROOT, { recursive: true });
  const mgr = new SessionManager(E2E_ROOT);

  // ---- 1. browser_start(jscall) → 导航 m34b-nested ----
  let r = await call(mgr, "browser_start", { url: PAGE, trace_profile: "jscall" });
  if ("error" in r) return finish(1, mgr);
  const sc0 = r["structuredContent"] as Record<string, any>;
  const sid = sc0["session_id"];
  const tr = sc0["trace_root"];
  check("browser_start(jscall) session up",
    fs.statSync(tr).isDirectory() && sc0["chrome_pid"],
    `sid=${sid} pid=${sc0["chrome_pid"]}`);

  r = await call(mgr, "browser_navigate", {
    session_id: sid, url: PAGE, wait_until: "load",
  });
  check("navigate m34b-nested.html",
    !("error" in r) &&
      String((r["structuredContent"] as any)["final_url"] ?? "").endsWith("m34b-nested.html"),
    String((r["structuredContent"] as any ?? {})["final_url"]));

  // ---- 2. wait_for jscall 落盘（嵌套页金标准 272）----
  r = await call(mgr, "wait_for", {
    session_id: sid, timeout_ms: 15000,
    condition: { call_count_ge: 150 },
  });
  const w = (r["structuredContent"] ?? {}) as Record<string, any>;
  check("wait_for(call_count_ge=150) met", w["met"] === true,
    `met=${w["met"]} elapsed=${w["elapsed_ms"]}ms`);

  // ---- 3. get_call_tree 文本树 ↔ 页面递归结构对拍 ----
  r = await call(mgr, "get_call_tree", { session_id: sid, max_depth: 8 });
  if ("error" in r) return finish(1, mgr);
  const tree = (r["structuredContent"] as Record<string, any>)["tree"] as string;
  console.log("\n----- get_call_tree (text, excerpt) -----");
  console.log(tree.split("\n").slice(0, 24).join("\n"));
  console.log("  ...");

  let rJson = await call(mgr, "get_call_tree", {
    session_id: sid, format: "json", max_depth: 64, max_nodes: 400,
  });
  if (!("forests" in ((rJson["structuredContent"] ?? {}) as object))) {
    // 256KB 文本预算截断（设计行为）——收窄预算重试
    rJson = await call(mgr, "get_call_tree", {
      session_id: sid, format: "json", max_depth: 64, max_nodes: 120,
    });
  }
  const scj = rJson["structuredContent"] as Record<string, any>;
  if (!("forests" in scj)) {
    check("get_call_tree(json) within 256KB budget", false,
      JSON.stringify(scj).slice(0, 200));
    return finish(1, mgr);
  }
  const stAll = scj["forests"] as Record<string, any>;
  const pid = Object.keys(stAll)[0];
  const stats = stAll[pid]["stats"];
  check("tree stats: ~272 calls, ≥3 roots, fib/d depth ≥ 12",
    stats["calls"] >= 200 && stats["roots"] >= 3 && stats["max_depth"] >= 12,
    `pid=${pid} calls=${stats["calls"]} roots=${stats["roots"]} ` +
    `max_depth=${stats["max_depth"]} jsct=${JSON.stringify(stats["jsct"])}`);

  const treesize = (n: Record<string, any>): number =>
    1 + (n["children"] || []).reduce((s: number, c: any) => s + treesize(c), 0);
  const allSizes = (n: Record<string, any>, acc: number[]): number[] => {
    acc.push(treesize(n));
    for (const c of (n["children"] || [])) allSizes(c, acc);
    return acc;
  };
  const top = stAll[pid]["trees"] as Array<Record<string, any>>;
  const sizes = [...new Set(top.flatMap((t) => allSizes(t, [])))].sort((a, b) => a - b);
  check("fib(10) subtree = 177 calls present", sizes.includes(177),
    `distinct subtree sizes=${sizes.join(",")}`);
  check("text tree renders roots + fold hints",
    tree.includes("[76]") || tree.includes(`[${top[0]["call_id"]}]`),
    (tree.split("\n")[2] || "").slice(0, 80));
  check("jsct 100% paired (by_id), no depth mismatch",
    stats["jsct"]["mode"] === "by_id" &&
      stats["jsct"]["depth_mismatches"] === 0 &&
      (stats["jsct"]["open_enters"] ?? 0) === 0,
    JSON.stringify(stats["jsct"]));

  // ---- 4. get_call_detail 钻取：script 76（或最深根）——源码 + effects ----
  const root76 = top.find((t) => t["call_id"] === 76);
  const target = root76 ? 76 : top[0]["call_id"];
  r = await call(mgr, "get_call_detail", {
    session_id: sid, pid: parseInt(pid, 10), call_id: target,
    source_context_lines: 20,
  });
  if ("error" in r) return finish(1, mgr);
  const d = r["structuredContent"] as Record<string, any>;
  const src = d["source_context"] || {};
  const texts = ((src["lines"] || []) as Array<{ text: string }>).map((l) => l["text"]);
  check("get_call_detail source context (script_*.js ±N lines)",
    String(src["file"] ?? "").startsWith("script_") &&
      texts.some((t) => t.includes("function fib")) &&
      texts.some((t) => t.includes("d(14)")),
    `file=${String(src["file"] ?? "").slice(0, 44)}… lines=${JSON.stringify(src["line_range"])}`);
  check("get_call_detail enter/leave slot fields",
    d["slots"]["leave"]["depth"] >= 1 &&
      "opcode" in d["slots"]["leave"] &&
      String(d["call"]["func"]["url"]).endsWith("m34b-nested.html"),
    `depth=${d["slots"]["leave"]["depth"]} func_line=${d["call"]["func"]["line"]}`);
  const ev = d["effects"] || {};
  check("get_call_detail effects mounted (domtrace get records)",
    (ev["count"] ?? 0) >= 3 &&
      ((ev["records"] || []).slice(0, 3) as Array<Record<string, any>>)
        .every((e) => e["type"] === "get"),
    `effects=${ev["count"]} first=${(ev["records"] || [{}])[0]["member"]}`);
  check("children summary present", d["children"]["count"] >= 5,
    `children=${d["children"]["count"]}`);

  // ---- 5. 预算控制 ----
  r = await call(mgr, "get_call_tree", { session_id: sid, max_nodes: 10 });
  const sc5 = r["structuredContent"] as Record<string, any>;
  check("budget: max_nodes=10 → omitted stats accurate",
    sc5["omitted"]["nodes"] >= stats["calls"] - 10 - 1 &&
      String(sc5["tree"]).includes("get_call_detail"),
    JSON.stringify(sc5["omitted"]));
  r = await call(mgr, "get_call_tree", {
    session_id: sid, root_call_id: target, max_depth: 64, max_nodes: 1000,
  });
  const t2 = (r["structuredContent"] as Record<string, any>)["tree"] as string;
  check("root_call_id filter renders single subtree",
    t2.includes(`[${target}]`) && t2.split("调用树 pid=").length - 1 === 1,
    `lines=${t2.split("\n").length}`);

  // ---- 6. MCP-1 回归面（不破坏）----
  r = await call(mgr, "get_summary", { session_id: sid, log: "jscall" });
  const jc = ((r["structuredContent"] as any)["logs"] || {})["jscall"] || {};
  check("MCP-1 regression: get_summary(jscall) intact",
    (((jc["call_stats"] || {})["total_calls"]) ?? 0) >= 150 && "jsct" in jc,
    `calls=${(jc["call_stats"] || {})["total_calls"]}`);
  r = await call(mgr, "get_records", {
    session_id: sid, log: "jscall", filters: { type: "call" }, limit: 3,
  });
  const recs = (r["structuredContent"] as any)["records"] as Array<Record<string, any>>;
  check("MCP-1 regression: get_records(jscall) intact",
    recs.length === 3 && recs.every((x) => x["kind"]),
    `kinds=${recs.map((x) => x["kind"]).join(",")}`);

  // ---- 7. browser_stop + 清理验证 ----
  r = await call(mgr, "browser_stop", { session_id: sid, grace_ms: 2000 });
  check("browser_stop returns file stats",
    ((r["structuredContent"] as any)["files"] || [])
      .some((f: Record<string, any>) => String(f["path"]).endsWith("run.jsonl")),
    `files=${((r["structuredContent"] as any)["files"] || []).length}`);
  // SIGKILL 后进程进入 zombie/退出路径有竞态——轮询至静默（上限 5s）
  let leftover = "";
  for (let i = 0; i < 10; i++) {
    await new Promise((res) => setTimeout(res, 500));
    leftover = pgrep(`user-data-dir=${tr}`);
    if (!leftover) break;
  }
  check("no leftover chrome processes", !leftover, `pids=${JSON.stringify(leftover)}`);

  return finish(0, mgr);
}

if (require.main === module) {
  void main().then((rc) => process.exit(rc));
}
