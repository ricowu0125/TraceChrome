/** 共享夹具路径与 hasXxx 辅助（conftest.py 等价物；node:test 无 skip-if 原语
 * 的部分用 t.skip() 动态跳）。 */
import * as fs from "fs";

export const M35 = "/data/trace/e2e/m35-final-reg-nested";
export const M2R_MIX = "/data/trace/acceptance/m2r-mix";
export const M34B = "/data/trace/e2e";
export const R3_BIN =
  "/data/trace/trace-takeover/work/runtime-capture/r3_jscall.bin";
export const R3_DICT =
  "/data/trace/trace-takeover/work/runtime-capture/r3_jscall.dict.jsonl";
export const CHROME_BIN = "/data/chromium/src/out/Default/chrome";

export function have(path: string): boolean {
  try {
    return fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function haveFile(path: string): boolean {
  try {
    return fs.statSync(path).isFile();
  } catch {
    return false;
  }
}

export const needsM35 = have(M35);
export const needsM2r = have(M2R_MIX);
export const needsM34b = have(M34B);
export const needsR3 = haveFile(R3_BIN) && haveFile(R3_DICT);
export const needsChrome = (() => {
  try {
    fs.accessSync(CHROME_BIN, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
})();
