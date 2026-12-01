"use strict";

var assert = require("assert");
var createNativeToStringProtector = require("./native_to_string");

var before = Object.getOwnPropertyDescriptor(Function.prototype, "toString");
var markNative = createNativeToStringProtector(globalThis);

function querySelector() {
  return 1;
}

var ownKeysBefore = Reflect.ownKeys(querySelector);
markNative(querySelector, "querySelector");
var ownKeysAfter = Reflect.ownKeys(querySelector);
var after = Object.getOwnPropertyDescriptor(Function.prototype, "toString");

function isConstructor(fn) {
  try {
    Reflect.construct(function () {}, [], fn);
    return true;
  } catch (error) {
    return false;
  }
}

assert.strictEqual(querySelector.toString(), "function querySelector() { [native code] }");
assert.deepStrictEqual(ownKeysAfter, ownKeysBefore);
assert.throws(
  function () {
    markNative(querySelector, "getElementById");
  },
  /name must match/
);
assert.throws(
  function () {
    markNative(querySelector, "querySelector", "function getElementById() { [native code] }");
  },
  /source name must match/
);
assert.strictEqual(after.writable, before.writable);
assert.strictEqual(after.enumerable, before.enumerable);
assert.strictEqual(after.configurable, before.configurable);
assert.strictEqual(after.value.name, before.value.name);
assert.strictEqual(after.value.length, before.value.length);
assert.deepStrictEqual(Reflect.ownKeys(after.value), Reflect.ownKeys(before.value));
assert.strictEqual(isConstructor(after.value), isConstructor(before.value));
assert.match(Function.prototype.toString.toString(), /^function toString\(\) \{ \[native code\] \}$/);
assert.match(function untouched() {}.toString(), /function untouched/);

process.stdout.write("native_to_string smoke passed\n");
