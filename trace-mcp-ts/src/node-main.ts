#!/usr/bin/env node
/** Node HTTP daemon entrypoint for Trace MCP (`node dist/node-main.js`).
 *
 * Starts SessionManager + McpServerCore + Streamable HTTP transport on
 * 127.0.0.1 (using TRACE_MCP_PORT or a random free port) and writes
 * `mcp-port.json` under `--data-dir`.
 *
 * CLI flags:
 *   --data-dir DIR       persistent config & trace storage directory
 *   --chrome-bin PATH    path to Chromium.app/Contents/MacOS/Chromium
 *   --trace-dir DIR      override trace output directory
 *   --profile GEAR       default profile gear (default: jscall)
 *   --auto-start [URL]   start a session immediately
 *   --quit-after MS      exit after MS milliseconds (clean shutdown)
 */
import * as path from "path";
import * as fs from "fs";
import { ShellRuntime } from "./shell-runtime";
import { loadConfig, saveConfig } from "./shell-state";

function argValue(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return undefined;
}
function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

async function main(): Promise<void> {
  const dataDir = argValue("--data-dir") || path.join(process.cwd(), "shell-data");
  fs.mkdirSync(dataDir, { recursive: true });
  const cfg = loadConfig(dataDir);
  if (hasFlag("--chrome-bin")) cfg.chromeBin = argValue("--chrome-bin")!;
  if (hasFlag("--trace-dir")) cfg.traceDir = argValue("--trace-dir")!;
  if (hasFlag("--profile")) cfg.profile = argValue("--profile")!;
  saveConfig(dataDir, cfg);

  const rt = new ShellRuntime(dataDir, cfg, {
    onLog: (line) => process.stdout.write(line + "\n"),
  });
  await rt.startMcpHttp();
  process.stdout.write(`@MCP_READY ${rt.http!.url} ${rt.discoveryPath}\n`);

  if (process.stdin.isTTY) {
    process.stdin.setEncoding("utf8");
    process.stdout.write("commands: start [url] | stop [sid] | snapshot | quit\n> ");
    process.stdin.on("data", async (d: string) => {
      const [cmd, ...rest] = d.trim().split(/\s+/);
      if (cmd === "start") {
        await rt.uiStartSession(rest[0]);
      } else if (cmd === "stop") {
        await rt.uiStopSession(rest[0]);
      } else if (cmd === "snapshot") {
        process.stdout.write(JSON.stringify(rt.uiSnapshot(), null, 1) + "\n");
      } else if (cmd === "quit") {
        await rt.shutdown();
        process.exit(0);
      }
      process.stdout.write("> ");
    });
  }

  if (hasFlag("--auto-start")) {
    const url = argValue("--auto-start");
    await rt.uiStartSession(url && url.startsWith("-") ? undefined : url);
  }
  const quitAfter = argValue("--quit-after");
  if (quitAfter !== undefined) {
    setTimeout(async () => {
      await rt.shutdown();
      process.exit(0);
    }, parseInt(quitAfter, 10));
  }
  process.on("SIGTERM", async () => {
    await rt.shutdown();
    process.exit(0);
  });
  process.on("SIGINT", async () => {
    await rt.shutdown();
    process.exit(0);
  });
}

main().catch((e) => {
  console.error("node-main failed:", e);
  process.exit(1);
});
