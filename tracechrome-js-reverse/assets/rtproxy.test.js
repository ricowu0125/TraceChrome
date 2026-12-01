"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rtproxy-test-"));
const logFile = path.join(tmpDir, "proxylog.test.jsonl");
process.env.PROXYLOG_PATH = logFile;

const { rtwatch, rt_log, fun_to_native, setLogInfo, getProxyLogPath } = require("./rtproxy.js");

assert.strictEqual(getProxyLogPath(), logFile);
setLogInfo(false);

// 1. WeakMap fun_to_native: zero own Symbol leakage + native toString appearance
function getParameter(p) { return p; }
fun_to_native(getParameter);
assert.strictEqual(Function.prototype.toString.call(getParameter), "function getParameter() { [native code] }");
assert.strictEqual(Function.prototype.toString.call(Function.prototype.toString), "function toString() { [native code] }");
assert.strictEqual(Object.getOwnPropertySymbols(getParameter).length, 0);

// 2. Symbol key safety in get / set / has + circular object summary safety
const doc = rtwatch({ URL: "https://example.com" }, "document");
const sym = Symbol("probe");
doc[sym] = 42;
assert.strictEqual(doc[sym], 42);
assert.strictEqual(sym in doc, true);
assert.strictEqual(doc.cookie, undefined); // missing known property on document
const cyclic = {};
cyclic.self = cyclic;
doc.cyclicProp = cyclic;
Object.keys(doc);
rt_log("document.createElement", "canvas", { nested: cyclic });

// 3. Verify proxylog.jsonl is valid JSONL with strictly increasing seq
const lines = fs.readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
assert.ok(lines.length >= 6);
for (let i = 1; i < lines.length; i++) {
  assert.strictEqual(lines[i].seq, lines[i - 1].seq + 1);
}
assert.ok(lines.some((r) => r.type === "get_missing_known" && r.path === "document" && r.prop === "cookie"));
assert.ok(lines.some((r) => r.type === "set" && r.prop === "Symbol(probe)"));
assert.ok(lines.some((r) => r.type === "rt_log" && r.path === "document.createElement"));

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log("rtproxy.test.js PASSED (" + lines.length + " JSONL events verified)");
