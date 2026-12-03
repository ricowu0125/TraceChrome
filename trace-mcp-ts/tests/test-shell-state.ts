/** Tests for shell-state config persistence + countTraceFiles helper. */
import test from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { loadConfig, saveConfig, defaultConfig, countTraceFiles, DEFAULT_TRACE_DIR } from "../src/shell-state";

test("shell-state: default + roundtrip", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rt-shell-"));
  const cfg = defaultConfig(tmp);
  assert.equal(cfg.profile, "jscall");
  assert.equal(cfg.headless, false);
  assert.equal(cfg.traceDir, process.env.TRACE_MCP_ROOT || DEFAULT_TRACE_DIR);
  cfg.profile = "network";
  saveConfig(tmp, cfg);
  const back = loadConfig(tmp);
  assert.equal(back.profile, "network");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("shell-state: countTraceFiles counts jsonl/bin/json/js recursively", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rt-count-"));
  fs.mkdirSync(path.join(tmp, "jscall"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "profile"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "run.jsonl"), "{}\n");
  fs.writeFileSync(path.join(tmp, "jscall", "trace.bin"), "xx");
  fs.writeFileSync(path.join(tmp, "profile", "pref.json"), "{}");
  fs.writeFileSync(path.join(tmp, "notes.txt"), "ignore me");
  assert.equal(countTraceFiles(tmp), 3);
  fs.rmSync(tmp, { recursive: true, force: true });
});
