/** 对拍（验收 2）：同一金标准夹具（m35-final-reg-nested）下 TS 与 Python 的
 * get_call_tree 文本树输出逐字节一致。
 *
 * Python 侧：trace-mcp 仓的 calltree.render_text 直接驱动（绕 MCP 层，
 * 排除两仓 make_result 序列化差异——对拍对象是树渲染本身）。
 * TS 侧：本仓 dist 的等价入口。
 *
 * 输出逐字节 diff；不一致时打印首个差异行与上下文。
 */
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as ct from "../src/decoders/calltree";

const M35 = "/data/trace/e2e/m35-final-reg-nested";
const PY_REPO = "/data/trace/trace-mcp";

const PY_DRIVER = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(PY_REPO, "src"))})
from trace_mcp.decoders import calltree as ct
root = ${JSON.stringify(M35)}
fs = ct.build_forest(root)
out = {}
for pid in fs.forests:
    b = ct.RenderBudget(max_depth=6, max_nodes=200)
    out[str(pid)] = ct.render_text(fs, pid=pid, budget=b)
    b2 = ct.RenderBudget(max_depth=64, max_nodes=2000)
    out[str(pid) + ":deep"] = ct.render_text(fs, pid=pid, budget=b2)
    b3 = ct.RenderBudget(max_depth=3, max_nodes=50, focus="Native")
    out[str(pid) + ":focus"] = ct.render_text(fs, pid=pid, budget=b3)
sys.stdout.write(json.dumps(out))
`;

function pyRender(): Record<string, string> {
  const tmp = path.join(os.tmpdir(), `cmp-py-${Date.now()}.py`);
  fs.writeFileSync(tmp, PY_DRIVER, "utf8");
  try {
    const out = cp.execSync(`python3 ${JSON.stringify(tmp)}`, {
      encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    });
    return JSON.parse(out);
  } finally {
    fs.unlinkSync(tmp);
  }
}

function tsRender(): Record<string, string> {
  const fsSet = ct.buildForest(M35);
  const out: Record<string, string> = {};
  for (const pid of fsSet.forests.keys()) {
    const b = { ...ct.defaultBudget(), max_depth: 6, max_nodes: 200 };
    out[String(pid)] = ct.renderText(fsSet, pid, b);
    const b2 = { ...ct.defaultBudget(), max_depth: 64, max_nodes: 2000 };
    out[String(pid) + ":deep"] = ct.renderText(fsSet, pid, b2);
    const b3 = { ...ct.defaultBudget(), max_depth: 3, max_nodes: 50, focus: "Native" };
    out[String(pid) + ":focus"] = ct.renderText(fsSet, pid, b3);
  }
  return out;
}

function firstDiff(a: string, b: string): string {
  const al = a.split("\n");
  const bl = b.split("\n");
  const n = Math.max(al.length, bl.length);
  for (let i = 0; i < n; i++) {
    if (al[i] !== bl[i]) {
      return (
        `line ${i + 1}:\n` +
        `  py: ${JSON.stringify(al[i] ?? "<missing>")}\n` +
        `  ts: ${JSON.stringify(bl[i] ?? "<missing>")}`
      );
    }
  }
  return "";
}

function main(): number {
  const py = pyRender();
  const ts = tsRender();
  const keys = [...new Set([...Object.keys(py), ...Object.keys(ts)])].sort();
  let failed = 0;
  for (const k of keys) {
    const a = py[k];
    const b = ts[k];
    if (a === undefined || b === undefined) {
      console.log(`FAIL  key ${k}: missing on ${a === undefined ? "py" : "ts"} side`);
      failed++;
      continue;
    }
    if (Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")) === 0) {
      console.log(`PASS  ${k}: ${a.split("\n").length} lines, ${Buffer.byteLength(a)} bytes identical`);
    } else {
      failed++;
      console.log(`FAIL  ${k} (${Buffer.byteLength(a)}B py vs ${Buffer.byteLength(b)}B ts)`);
      console.log(firstDiff(a, b));
      // 差异行数统计
      const al = a.split("\n");
      const bl = b.split("\n");
      let ndiff = 0;
      for (let i = 0; i < Math.max(al.length, bl.length); i++) {
        if (al[i] !== bl[i]) ndiff++;
      }
      console.log(`  differing lines: ${ndiff}`);
    }
  }
  const total = keys.length;
  console.log(`\n===== compare-trees: ${total - failed}/${total} variants byte-identical =====`);
  return failed === 0 ? 0 : 1;
}

if (require.main === module) {
  process.exit(main());
}
