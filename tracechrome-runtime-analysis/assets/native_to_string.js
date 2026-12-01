"use strict";

function createNativeToStringProtector(globalObject) {
  if (!globalObject || !globalObject.Function || !globalObject.WeakMap) {
    throw new TypeError("A JavaScript realm with Function and WeakMap is required");
  }

  var functionPrototype = globalObject.Function.prototype;
  var descriptor = globalObject.Object.getOwnPropertyDescriptor(functionPrototype, "toString");
  if (!descriptor || typeof descriptor.value !== "function") {
    throw new TypeError("Function.prototype.toString is unavailable");
  }

  var originalToString = descriptor.value;
  var sources = new globalObject.WeakMap();
  var reflectApply = globalObject.Reflect.apply;

  function formatNativeSource(name) {
    return "function " + (name || "") + "() { [native code] }";
  }

  var protectedToString = {
    toString() {
      if (typeof this === "function" && sources.has(this)) {
        return sources.get(this);
      }
      return reflectApply(originalToString, this, []);
    }
  }.toString;

  sources.set(protectedToString, formatNativeSource("toString"));
  globalObject.Object.defineProperty(functionPrototype, "toString", {
    value: protectedToString,
    writable: descriptor.writable,
    enumerable: descriptor.enumerable,
    configurable: descriptor.configurable
  });

  return function markNative(fn, name, source) {
    if (typeof fn !== "function") {
      throw new TypeError("markNative expects a function");
    }
    var effectiveName = name === undefined || name === null ? fn.name : String(name);
    if (effectiveName !== fn.name) {
      throw new TypeError("markNative name must match fn.name");
    }
    if (source !== undefined && typeof source !== "string") {
      throw new TypeError("markNative source must be a string");
    }
    if (source !== undefined) {
      var match = /^function\s*([^\s(]*)\s*\(/.exec(source);
      if (match && match[1] !== effectiveName) {
        throw new TypeError("markNative source name must match fn.name");
      }
    }
    sources.set(fn, source || formatNativeSource(effectiveName));
    return fn;
  };
}

module.exports = createNativeToStringProtector;
