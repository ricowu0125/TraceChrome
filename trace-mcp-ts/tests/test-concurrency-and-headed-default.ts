/** Concurrency hardening & headed-default regression tests (v0.5.1):
 * 1. browser_start & defaultConfig default to headed mode (headless === false).
 * 2. Two HTTP MCP clients (distinct Mcp-Session-Id) each bound to their own browser session
 *    route omitted session_id strictly to their own session with zero cross-talk.
 * 3. Unbound client omitting session_id when >=2 sessions are running gets an explicit error
 *    instead of silently hijacking the newest session.
 * 4. pickDevtoolsPortAsync called 10x concurrently returns 10 unique ports.
 */
import test from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  SessionManager, STATE_RUNNING, STATE_STOPPED, runWithMcpContext,
} from "../src/session";
import { pickDevtoolsPortAsync } from "../src/chrome";
import { defaultConfig } from "../src/shell-state";
import { TOOLS } from "../src/tools/common";
import "../src/tools/control";

test("headed mode is the default in browser_start schema and defaultConfig", () => {
  const tool = TOOLS.get("browser_start");
  assert.ok(tool, "browser_start registered");
  assert.equal(tool!.input_schema.properties.headless.default, false);
  const cfg = defaultConfig("/tmp/trace-test-cfg");
  assert.equal(cfg.headless, false);
});

test("multi-agent Mcp-Session-Id isolation prevents silent cross-session hijacking", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trace-conc-"));
  try {
    const mgr = new SessionManager(tmp);
    const sA = mgr.newSession();
    const sB = mgr.newSession();
    mgr.setState(sA, STATE_RUNNING);
    mgr.setState(sB, STATE_RUNNING);
    mgr.bindClientSession("mcp-client-A", sA.session_id);
    mgr.bindClientSession("mcp-client-B", sB.session_id);

    // Client A omitting session_id gets Session A (NOT newer Session B!)
    const resolvedA = runWithMcpContext({ mcpSessionId: "mcp-client-A" }, () => mgr.get(undefined));
    assert.equal(resolvedA.session_id, sA.session_id);

    // Client B omitting session_id gets Session B
    const resolvedB = runWithMcpContext({ mcpSessionId: "mcp-client-B" }, () => mgr.get(undefined));
    assert.equal(resolvedB.session_id, sB.session_id);

    // Unbound Client C omitting session_id when 2 sessions are running MUST throw (never silently hijack)
    assert.throws(
      () => runWithMcpContext({ mcpSessionId: "mcp-client-C" }, () => mgr.get(undefined)),
      /multiple running sessions/,
    );

    // Explicit session_id always works for any client
    const explicit = runWithMcpContext({ mcpSessionId: "mcp-client-C" }, () => mgr.get(sA.session_id));
    assert.equal(explicit.session_id, sA.session_id);

    // Even after Client A stops its session while Client B is still running, Client A still reads its own stopped session!
    mgr.setState(sA, STATE_STOPPED);
    const afterStopA = runWithMcpContext({ mcpSessionId: "mcp-client-A" }, () => mgr.get(undefined));
    assert.equal(afterStopA.session_id, sA.session_id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pickDevtoolsPortAsync allocates 10 unique ports concurrently", async () => {
  const ports = await Promise.all(Array.from({ length: 10 }, () => pickDevtoolsPortAsync()));
  assert.equal(ports.length, 10);
  const uniq = new Set(ports);
  assert.equal(uniq.size, 10, `expected 10 unique ports, got ${ports.join(",")}`);
  for (const p of ports) {
    assert.ok(p > 0 && p <= 65535);
  }
});
