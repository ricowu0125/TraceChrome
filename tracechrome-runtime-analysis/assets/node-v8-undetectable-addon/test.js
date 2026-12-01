"use strict";

const assert = require("node:assert/strict");
const addon = require(".");

const all = addon.createHTMLAllCollection();

const observed = {
  typeofValue: typeof all,
  booleanValue: Boolean(all),
  eqUndefined: all == undefined,
  strictEqUndefined: all === undefined,
  eqNull: all == null,
  strictEqNull: all === null,
  toString: Object.prototype.toString.call(all),
  length: all.length,
  itemResult: all.item(0),
  namedItemResult: all.namedItem("x"),
  callResult: all("x"),
  isUndetectable: addon.isUndetectable(all)
};

console.log(observed);

assert.equal(observed.typeofValue, "undefined");
assert.equal(observed.booleanValue, false);
assert.equal(observed.eqUndefined, true);
assert.equal(observed.strictEqUndefined, false);
assert.equal(observed.eqNull, true);
assert.equal(observed.strictEqNull, false);
assert.equal(observed.toString, "[object HTMLAllCollection]");
assert.equal(observed.length, 0);
assert.equal(observed.itemResult, null);
assert.equal(observed.namedItemResult, null);
assert.equal(observed.callResult, null);
assert.equal(observed.isUndetectable, true);

console.log("ok");
