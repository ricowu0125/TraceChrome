/** Persistent configuration & trace directory helpers for the MCP HTTP daemon. */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export const DEFAULT_TRACE_DIR = path.join(os.homedir(), "Downloads", "TraceChromeLog");

export interface ShellConfig {
  chromeBin: string;
  traceDir: string;         // mcpRoot: sessions/ + sessions.json live here
  profile: string;          // 7 gears: minimal|dom|jscall|jscall-opcode|wasm|network|full
  headless: boolean;
}

export const PROFILE_GEAR_ORDER = [
  "minimal", "dom", "jscall", "jscall-opcode", "wasm", "network", "full",
];

export function defaultConfig(_dataDir: string): ShellConfig {
  return {
    chromeBin:
      process.env.TRACE_CHROME_BIN ||
      process.env.TRACE_CHROME ||
      "/data/chromium/src/out/Default/chrome",
    traceDir: process.env.TRACE_MCP_ROOT || DEFAULT_TRACE_DIR,
    profile: "jscall",
    headless: false,
  };
}

export function loadConfig(dataDir: string): ShellConfig {
  const p = path.join(dataDir, "shell-config.json");
  try {
    const saved = JSON.parse(fs.readFileSync(p, "utf8"));
    return { ...defaultConfig(dataDir), ...saved };
  } catch {
    return defaultConfig(dataDir);
  }
}

export function saveConfig(dataDir: string, cfg: ShellConfig): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const p = path.join(dataDir, "shell-config.json");
  const tmp = `${p}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 10)}`;
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), "utf8");
  fs.renameSync(tmp, p);
}

/** Count trace artifacts under a session trace_root (jsonl/bin/json/js). */
export function countTraceFiles(traceRoot: string): number {
  let n = 0;
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const fn of names) {
      const p = path.join(dir, fn);
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (/\.(jsonl|bin|json|js)$/.test(fn)) n++;
    }
  };
  walk(traceRoot);
  return n;
}
