/** profiles + session 注册表 + set_trace_config 双级语义（1:1 移植）。 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as profiles from "../src/profiles";
import { parseDevtoolsVersion } from "../src/chrome";
import {
  SessionManager, STATE_RUNNING, STATE_STOPPED,
} from "../src/session";
import type { Session } from "../src/session";
import { callToolSync } from "../src/server";

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "t-prof-"));
}

describe("profiles", () => {
  test("default full", () => {
    const env = profiles.resolveProfile(null);
    assert.equal(env["MOZ_DOM_JSCALL_TRACE"], "1");
    assert.equal(env["MOZ_DOM_JSCALL_SOURCE"], "1");
    assert.equal(env["MOZ_DOM_HTTP_PACKET_TRACE"], "1");
    assert.equal(env["MOZ_DOM_ENTROPY_TRACE"], "1");
    assert.equal(env["MOZ_DOM_JSCALL_CAUGHT_EXCEPTION"], "1");
    assert.equal(env["MOZ_DOM_TRACE"], "1");
    assert.equal(env["MOZ_DOM_TRACE_ASYNC"], "0"); // 自动追加
  });

  test("all seven profiles resolve", () => {
    for (const name of ["minimal", "dom", "jscall", "jscall-opcode", "wasm", "network", "full"]) {
      const env = profiles.resolveProfile(name);
      assert.ok(Object.keys(env).length > 0, name);
    }
  });

  test("full records entropy", () => {
    const env = profiles.resolveProfile("full");
    assert.equal(env["MOZ_DOM_ENTROPY_TRACE"], "1");
  });

  test("minimal baseline", () => {
    const env = profiles.resolveProfile("minimal");
    assert.deepEqual(env, { MOZ_DOM_TRACE: "1", MOZ_DOM_TRACE_ASYNC: "0" });
  });

  test("explicit map", () => {
    const env = profiles.resolveProfile({
      MOZ_DOM_TRACE: "1", MOZ_DOM_JSCALL_TRACE: "1",
    });
    assert.equal(env["MOZ_DOM_JSCALL_TRACE"], "1");
  });

  test("unknown profile rejected", () => {
    assert.throws(() => profiles.resolveProfile("nope"), profiles.EnvError);
  });

  test("non-MOZ_DOM rejected", () => {
    assert.throws(
      () => profiles.resolveProfile(null, { PATH: "/x" }), profiles.EnvError);
  });

  test("misspelled MOZ_DOM rejected", () => {
    assert.throws(
      () => profiles.resolveProfile(null, { MOZ_DOM_TRACE_TYPO: "1" }), profiles.EnvError);
  });

  test("extra_env override", () => {
    const env = profiles.resolveProfile("jscall", { MOZ_DOM_JSCALL_LIMIT: "100" });
    assert.equal(env["MOZ_DOM_JSCALL_LIMIT"], "100");
  });

  test("async override allowed", () => {
    const env = profiles.resolveProfile("jscall", { MOZ_DOM_TRACE_ASYNC: "1" });
    assert.equal(env["MOZ_DOM_TRACE_ASYNC"], "1");
  });
});

describe("session registry", () => {
  test("new + persist across restart", () => {
    const root = tmpRoot();
    process.env.TRACE_MCP_ROOT = root;
    const mgr = new SessionManager(root);
    const s = mgr.newSession();
    assert.ok(s.trace_root.startsWith(path.join(root, "sessions")));
    mgr.setState(s, STATE_STOPPED);
    // 重启语义：重新加载注册表
    const mgr2 = new SessionManager(root);
    assert.ok(mgr2.sessions.has(s.session_id));
    assert.equal(mgr2.sessions.get(s.session_id)!.state, STATE_STOPPED);
  });

  test("get default running", () => {
    const root = tmpRoot();
    const mgr = new SessionManager(root);
    const s = mgr.newSession();
    mgr.setState(s, STATE_RUNNING);
    assert.equal(mgr.get(null).session_id, s.session_id);
  });
});

describe("set_trace_config 双级语义", () => {
  const mk = () => {
    const root = tmpRoot();
    return new SessionManager(root);
  };

  test("not running: profile stored as pending", async () => {
    const mgr = mk();
    const s = mgr.newSession();
    const r = await callToolSync(mgr, "set_trace_config", {
      session_id: s.session_id, profile: "wasm",
    });
    const sc = r["structuredContent"] as Record<string, any>;
    assert.equal(sc["applied"], "next_start");
    assert.equal(s.pending_profile, "wasm");
    assert.ok("MOZ_DOM_WASM_DUMP" in s.effective_env);
  });

  test("gate requires running", async () => {
    const mgr = mk();
    const s = mgr.newSession();
    const r = await callToolSync(mgr, "set_trace_config", {
      session_id: s.session_id, gate: "open",
    });
    const sc = r["structuredContent"] as Record<string, any>;
    assert.ok(sc["warning"]);
    assert.ok(String(sc["warning"]).includes("running"));
    assert.equal(sc["gate_open"], null);
  });

  test("running profile change warns restart", async () => {
    const mgr = mk();
    const s = mgr.newSession();
    mgr.setState(s, "running");
    const r = await callToolSync(mgr, "set_trace_config", {
      session_id: s.session_id, profile: "minimal",
    });
    const sc = r["structuredContent"] as Record<string, any>;
    assert.equal(sc["applied"], "next_start");
    assert.ok(sc["warning"]);
    assert.ok(String(sc["warning"]).includes("restart"));
  });

  test("invalid profile rejected", async () => {
    const mgr = mk();
    const s = mgr.newSession();
    const r = await callToolSync(mgr, "set_trace_config", {
      session_id: s.session_id, profile: "bogus",
    });
    assert.ok("error" in r);
  });

  test("gate open/close default path", async () => {
    const mgr = mk();
    const s = mgr.newSession();
    mgr.setState(s, "running");
    s.effective_env = { MOZ_DOM_TRACE: "1" };
    const gate = path.join(s.trace_root, "trace.gate");
    let r = await callToolSync(mgr, "set_trace_config", {
      session_id: s.session_id, gate: "open",
    });
    let sc = r["structuredContent"] as Record<string, any>;
    assert.equal(sc["applied"], "runtime_gate");
    assert.equal(sc["gate_open"], true);
    assert.equal(sc["gate_session"], 1);
    assert.ok(fs.existsSync(gate));
    r = await callToolSync(mgr, "set_trace_config", {
      session_id: s.session_id, gate: "close",
    });
    sc = r["structuredContent"] as Record<string, any>;
    assert.equal(sc["gate_open"], false);
    assert.equal(sc["gate_session"], 2);
    assert.ok(!fs.existsSync(gate));
  });

  test("gate honors env path", async () => {
    const mgr = mk();
    const s = mgr.newSession();
    mgr.setState(s, "running");
    const gate = path.join(s.trace_root, "custom.gate");
    s.effective_env = { MOZ_DOM_TRACE_GATE: gate };
    await callToolSync(mgr, "set_trace_config", {
      session_id: s.session_id, gate: "open",
    });
    assert.ok(fs.existsSync(gate));
    assert.equal(s.gate_path, gate);
  });
});

describe("devtools version", () => {
  test("parse webSocketDebuggerUrl", () => {
    const got = parseDevtoolsVersion(JSON.stringify({
      webSocketDebuggerUrl: "ws://127.0.0.1:54289/devtools/browser/abc",
    }));
    assert.deepEqual(got, [54289, "/devtools/browser/abc"]);
    assert.equal(parseDevtoolsVersion("not json"), null);
    assert.equal(parseDevtoolsVersion("{}"), null);
  });
});

// Session 类型占位引用（避免未使用 import 报错）
void 0;
