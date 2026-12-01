"use strict";

/**
 * TraceChrome Runtime Analysis — 只读 Node 宿主环境观测代理底座 (assets/rtproxy.js)
 *
 * 能力：
 *  1. proxylog.jsonl：每次 Node 启动自动覆盖清空，严格递增 seq 追加原始代理事件；
 *     支持通过环境变量 PROXYLOG_PATH 指定固定文件路径（多 runtime 场景）。
 *  2. rtwatch(obj, name)：对明确宿主对象挂轻量 Proxy (get / set / has / ownKeys)，
 *     安全处理 Symbol key、循环引用、BigInt 与函数摘要，绝不因日志序列化抛异常。
 *  3. rt_log(...) / setLogInfo(bool)：可开关终端回显（关闭回显不影响 proxylog.jsonl 落盘）。
 *  4. fun_to_native(fn, customName?, customSource?)：基于 WeakMap 的无痕 Function.prototype.toString 保护，
 *     不在函数对象上挂载任何可被 Object.getOwnPropertySymbols / getOwnPropertyNames 检出的属性。
 */

const fs = require("fs");
const path = require("path");

const originConsoleLog = console.log.bind(console);
const originConsoleError = console.error.bind(console);

let _logInfo = false;
let _seq = 0;

const proxyLogPath = process.env.PROXYLOG_PATH
  ? path.resolve(process.env.PROXYLOG_PATH)
  : path.resolve(process.cwd(), "proxylog.jsonl");

try {
  fs.mkdirSync(path.dirname(proxyLogPath), { recursive: true });
  fs.writeFileSync(proxyLogPath, "", "utf8");
} catch (err) {
  originConsoleError(`[rtproxy] ERROR: failed to initialize ${proxyLogPath}:`, err);
}

function keyToString(key) {
  if (typeof key === "symbol") {
    return key.toString();
  }
  return String(key);
}

function summarizeValue(val, depth, seen) {
  if (val === null) return null;
  const t = typeof val;
  if (t === "undefined") return "[Undefined]";
  if (t === "boolean" || t === "number") {
    return Number.isNaN(val) || !Number.isFinite(val) ? String(val) : val;
  }
  if (t === "bigint") return `${val.toString()}n`;
  if (t === "symbol") return val.toString();
  if (t === "string") {
    return val.length > 512 ? `${val.slice(0, 512)}...(${val.length})` : val;
  }
  if (t === "function") {
    return `[Function ${val.name || "anonymous"}]`;
  }
  if (depth >= 2) {
    const ctor = val && val.constructor && val.constructor.name ? val.constructor.name : "Object";
    return `[Object ${ctor}]`;
  }
  if (!seen) seen = new WeakSet();
  if (seen.has(val)) return "[Circular]";
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      const cap = Math.min(val.length, 16);
      const out = [];
      for (let i = 0; i < cap; i++) {
        out.push(summarizeValue(val[i], depth + 1, seen));
      }
      if (val.length > cap) out.push(`...(${val.length})`);
      return out;
    }
    const tag = Object.prototype.toString.call(val);
    if (tag !== "[object Object]") {
      return tag;
    }
    const keys = Object.keys(val);
    const cap = Math.min(keys.length, 16);
    const out = {};
    for (let i = 0; i < cap; i++) {
      const k = keys[i];
      try {
        out[k] = summarizeValue(val[k], depth + 1, seen);
      } catch (e) {
        out[k] = `[Throws ${e && e.name ? e.name : "Error"}]`;
      }
    }
    if (keys.length > cap) out.__moreKeys = keys.length - cap;
    return out;
  } catch (e) {
    return `[Unserializable ${e && e.name ? e.name : "Error"}]`;
  }
}

function writeProxyEvent(event) {
  const record = Object.assign({ seq: ++_seq, ts: Date.now() }, event);
  let line;
  try {
    line = JSON.stringify(record) + "\n";
  } catch (err) {
    line =
      JSON.stringify({
        seq: record.seq,
        ts: record.ts,
        type: record.type || "unknown",
        path: record.path || "",
        error: `serialize_failed: ${err && err.message ? err.message : String(err)}`,
      }) + "\n";
  }
  try {
    fs.appendFileSync(proxyLogPath, line, "utf8");
  } catch (err) {
    originConsoleError(`[rtproxy] ERROR: failed to append to ${proxyLogPath}:`, err);
  }
}

function rt_log() {
  const args = Array.prototype.slice.call(arguments);
  writeProxyEvent({
    type: "rt_log",
    path: args.length > 0 ? keyToString(args[0]) : "",
    args: args.slice(1).map((a) => summarizeValue(a, 0)),
  });
  if (_logInfo) {
    return originConsoleLog.apply(console, args);
  }
}

function setLogInfo(enabled) {
  _logInfo = !!enabled;
}

function getProxyLogPath() {
  return proxyLogPath;
}

const defaultFilterProps = [
  "Math", "Proxy", "Promise", "Array", "isNaN", "encodeURI", "Uint8Array",
  "toJSON", "parseInt", Symbol.toPrimitive, "String", "Object", "Symbol",
  "ActiveXObject", "mozHidden", "attachEvent", "Date", "_phantom",
  "domAutomation", "XDomainRequest", "emit", "spawn", "callPhantom",
  "Buffer", "__nightmare", "_Selenium_IDE_Recorder",
  "__$webdriverAsyncExecutor", "__driver_evaluate", "__driver_unwrapped",
  "__fxdriver_evaluate", "__fxdriver_unwrapped", "__lastWatirAlert",
  "__lastWatirConfirm", "__lastWatirPrompt", "__phantomas",
  "__selenium_evaluate", "__selenium_unwrapped", "__webdriverFuncgeb",
  "__webdriver__chr", "__webdriver_evaluate", "__webdriver_script_fn",
  "__webdriver_script_func", "__webdriver_unwrapped", "callSelenium",
  "calledPhantom", "calledSelenium", "domAutomationController",
  "watinExpressionError", "watinExpressionResult",
  "spynner_additional_js_loaded", "$chrome_asyncScriptInfo",
  "__webdriver_script_function", "SharedArrayBuffer", "documentMode",
  "opera", "InstallTrigger", "mozInnerScreenY", "RegExp",
];

const existsobj = {
  windowEnumerable: [
    "window", "self", "document", "name", "location", "customElements", "history",
    "navigation", "locationbar", "menubar", "personalbar", "scrollbars", "statusbar",
    "toolbar", "status", "closed", "frames", "length", "top", "opener", "parent",
    "frameElement", "navigator", "origin", "external", "screen", "innerWidth",
    "innerHeight", "scrollX", "pageXOffset", "scrollY", "pageYOffset",
    "visualViewport", "screenX", "screenY", "outerWidth", "outerHeight",
    "devicePixelRatio", "event", "clientInformation", "screenLeft", "screenTop",
    "styleMedia", "trustedTypes", "performance", "crypto", "indexedDB",
    "sessionStorage", "localStorage", "isSecureContext", "crossOriginIsolated",
    "scheduler", "alert", "atob", "blur", "btoa", "cancelAnimationFrame",
    "cancelIdleCallback", "clearInterval", "clearTimeout", "close", "confirm",
    "createImageBitmap", "fetch", "find", "focus", "getComputedStyle", "getSelection",
    "matchMedia", "moveBy", "moveTo", "open", "postMessage", "print", "prompt",
    "queueMicrotask", "reportError", "requestAnimationFrame", "requestIdleCallback",
    "resizeBy", "resizeTo", "scroll", "scrollBy", "scrollTo", "setInterval",
    "setTimeout", "stop", "structuredClone", "chrome", "caches", "cookieStore",
    "speechSynthesis", "addEventListener", "dispatchEvent", "removeEventListener",
  ],
  documentEnumerable: [
    "location", "implementation", "URL", "documentURI", "compatMode", "characterSet",
    "charset", "inputEncoding", "contentType", "doctype", "documentElement",
    "domain", "referrer", "cookie", "lastModified", "readyState", "title", "dir",
    "body", "head", "images", "embeds", "plugins", "links", "forms", "scripts",
    "currentScript", "defaultView", "designMode", "onreadystatechange", "all",
    "scrollingElement", "hidden", "visibilityState", "wasDiscarded", "prerendering",
    "featurePolicy", "fullscreenEnabled", "fullscreenElement", "children",
    "firstElementChild", "lastElementChild", "childElementCount", "activeElement",
    "styleSheets", "adoptedStyleSheets", "fonts", "createAttribute", "createComment",
    "createDocumentFragment", "createElement", "createElementNS", "createEvent",
    "createRange", "createTextNode", "createTreeWalker", "elementFromPoint",
    "elementsFromPoint", "getElementById", "getElementsByClassName",
    "getElementsByName", "getElementsByTagName", "getSelection", "hasFocus",
    "querySelector", "querySelectorAll", "write", "writeln", "nodeType", "nodeName",
    "baseURI", "isConnected", "ownerDocument", "parentNode", "childNodes",
    "firstChild", "lastChild", "appendChild", "cloneNode", "contains",
    "insertBefore", "removeChild", "replaceChild", "addEventListener",
    "dispatchEvent", "removeEventListener",
  ],
  navigatorEnumerable: [
    "vendorSub", "productSub", "vendor", "maxTouchPoints", "scheduling",
    "userActivation", "doNotTrack", "geolocation", "connection", "plugins",
    "mimeTypes", "pdfViewerEnabled", "hardwareConcurrency", "cookieEnabled",
    "appCodeName", "appName", "appVersion", "platform", "product", "userAgent",
    "language", "languages", "onLine", "webdriver", "getGamepads", "javaEnabled",
    "sendBeacon", "vibrate", "bluetooth", "clipboard", "credentials", "keyboard",
    "mediaDevices", "storage", "serviceWorker", "deviceMemory", "userAgentData",
    "mediaCapabilities", "permissions", "gpu", "locks", "usb", "hid", "serial",
  ],
};

const NODE_INSPECT_SYM = Symbol.for("nodejs.util.inspect.custom");
const DEBUG_DESC_SYM = Symbol.for("debug.description");

function rtwatch(obj, name) {
  const label = name ? String(name) : "obj";
  return new Proxy(obj, {
    get(target, property, receiver) {
      let val;
      try {
        val = Reflect.get(target, property, receiver);
      } catch (err) {
        writeProxyEvent({
          type: "get_throw",
          path: label,
          prop: keyToString(property),
          error: `${err && err.name ? err.name : "Error"}: ${err && err.message ? err.message : String(err)}`,
        });
        throw err;
      }

      if (
        property === NODE_INSPECT_SYM ||
        property === DEBUG_DESC_SYM ||
        defaultFilterProps.includes(property)
      ) {
        return val;
      }

      const propStr = keyToString(property);
      const missingKnown =
        val === undefined &&
        ((label === "window" && existsobj.windowEnumerable.includes(propStr)) ||
          (label === "document" && existsobj.documentEnumerable.includes(propStr)) ||
          (label === "navigator" && existsobj.navigatorEnumerable.includes(propStr)));

      writeProxyEvent({
        type: missingKnown ? "get_missing_known" : "get",
        path: label,
        prop: propStr,
        result: summarizeValue(val, 0),
      });

      if (_logInfo) {
        if (missingKnown) {
          originConsoleLog(`[rtproxy] 缺失已知宿主属性: ${label}.${propStr} => undefined`);
        } else {
          originConsoleLog(`[rtproxy] get ${label}.${propStr} =>`, typeof val === "function" ? "function" : val);
        }
      }
      return val;
    },

    set(target, property, newValue, receiver) {
      const propStr = keyToString(property);
      let ok;
      try {
        ok = Reflect.set(target, property, newValue, receiver);
      } catch (err) {
        writeProxyEvent({
          type: "set_throw",
          path: label,
          prop: propStr,
          args: [summarizeValue(newValue, 0)],
          error: `${err && err.name ? err.name : "Error"}: ${err && err.message ? err.message : String(err)}`,
        });
        throw err;
      }
      writeProxyEvent({
        type: "set",
        path: label,
        prop: propStr,
        args: [summarizeValue(newValue, 0)],
        result: ok,
      });
      if (_logInfo) {
        originConsoleLog(`[rtproxy] set ${label}.${propStr} =>`, typeof newValue === "function" ? "function" : newValue);
      }
      return ok;
    },

    has(target, key) {
      const result = Reflect.has(target, key);
      if (key === Symbol.iterator) {
        return result;
      }
      const propStr = keyToString(key);
      writeProxyEvent({
        type: "has",
        path: label,
        prop: propStr,
        result,
      });
      if (_logInfo) {
        originConsoleLog(`[rtproxy] has ${propStr} in ${label} =>`, result);
      }
      return result;
    },

    ownKeys(target) {
      const keys = Reflect.ownKeys(target);
      writeProxyEvent({
        type: "ownKeys",
        path: label,
        result: keys.slice(0, 64).map(keyToString),
      });
      if (_logInfo) {
        originConsoleLog(`[rtproxy] ownKeys ${label} (${keys.length})`);
      }
      return keys;
    },
  });
}

// WeakMap 无痕 Function.prototype.toString 保护（不污染函数自身 Symbol / 属性表）
function createNativeToStringProtector(globalObject) {
  const g = globalObject || globalThis;
  const functionPrototype = g.Function.prototype;
  const descriptor = g.Object.getOwnPropertyDescriptor(functionPrototype, "toString");
  const originalToString = descriptor.value;
  const sources = new g.WeakMap();
  const reflectApply = g.Reflect.apply;

  function formatNativeSource(name) {
    return `function ${name || ""}() { [native code] }`;
  }

  const protectedToString = {
    toString() {
      if (typeof this === "function" && sources.has(this)) {
        return sources.get(this);
      }
      return reflectApply(originalToString, this, []);
    },
  }.toString;

  sources.set(protectedToString, formatNativeSource("toString"));
  g.Object.defineProperty(functionPrototype, "toString", {
    value: protectedToString,
    writable: descriptor.writable,
    enumerable: descriptor.enumerable,
    configurable: descriptor.configurable,
  });

  return function fun_to_native(fn, customName, customSource) {
    if (typeof fn !== "function") {
      throw new TypeError("fun_to_native expects a function");
    }
    const effectiveName = customName !== undefined && customName !== null ? String(customName) : fn.name;
    if (customName !== undefined && customName !== null && fn.name !== effectiveName) {
      try {
        g.Object.defineProperty(fn, "name", {
          value: effectiveName,
          writable: false,
          enumerable: false,
          configurable: true,
        });
      } catch {
        /* ignore non-configurable name */
      }
    }
    sources.set(fn, customSource || formatNativeSource(effectiveName));
    return fn;
  };
}

const fun_to_native = createNativeToStringProtector(globalThis);

// 兼容老代码全局访问（不覆写 document/location/navigator 等宿主对象，交由 code.js 各大区按证据定义）
Object.defineProperty(globalThis, "rt_loginfo", {
  get() {
    return _logInfo;
  },
  set(v) {
    _logInfo = !!v;
  },
  configurable: true,
});
globalThis.rt_log = rt_log;
globalThis.rtwatch = rtwatch;
globalThis.fun_to_native = fun_to_native;

module.exports = {
  rtwatch,
  rt_log,
  fun_to_native,
  createNativeToStringProtector,
  setLogInfo,
  getProxyLogPath,
  defaultFilterProps,
  existsobj,
};
