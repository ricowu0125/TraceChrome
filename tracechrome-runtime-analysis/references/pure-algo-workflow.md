# 纯算还原路线指南（TraceChrome `algo` 档 + `slice_algo_trace`）

本路线面向**不跑原始混淆脚本、直接还原为独立纯算代码（Python / JS / Go 等无浏览器依赖实现）**的场景。

> **为什么本路线不需要补环境的重约束？**
> `assets/rtproxy.js`、固定 DOM 大区、`fun_to_native`、原型链模板等规则仅适用于“在 Node/`iv8` 中原样运行混淆脚本”的补环境路线；纯算还原直接从内核操作数与内存真值重建干净算法，**无需套用上述补环境限制**，只需遵守文末 **3 条轻量原则**。

---

## 一、何时优先选纯算还原路线

- 用户明确要求输出纯 Python / JS / Go 算法实现（无 Node 补环境 / 无 `iv8` 依赖）；
- 或通过 `slice_algo_trace(mode="anchors")` 看到目标参数是清晰的“明文组装 → 摘要/加密/压缩/Wasm 计算 → 编码 → 发包”链路，算法体量可控，直接纯算比维护完整浏览器宿主更干净、更稳定。

---

## 二、极简 4 步纯算工作流

### 第 1 步：`algo` 档采集（自动防 V8 JIT 逃逸）
```json
{
  "url": "https://target.example/",
  "trace_profile": "algo",
  "headless": false
}
```
- `algo` 档自动注入 `--js-flags=--no-sparkplug --no-maglev --no-turbofan`，保证热循环与 JS VM 解释器始终留在 Ignition，不丢操作数日志；
- 若目标站点脚本较多、想降噪提速，可加 `extra_env: {"MOZ_DOM_ALGO_URL": "<目标脚本URL子串>"}`（以及按需调大 `MOZ_DOM_ALGO_LIMIT` 或 `MOZ_DOM_WASM_MEM_BYTES`）；
- 触发目标请求后调用 `browser_stop()` 落盘。

### 第 2 步：锚点定界（把范围缩小 99%）
1. 用 `get_http_flows` 找到目标发包，拿到 `request_key`；
2. 调 `slice_algo_trace(request_key="<key>", mode="anchors", window=50000)`：
   - 直接按统一单调 `seq` 时间轴拿到 `JSON.stringify` / `TextEncoder.encode` / `TypedArray` / `DataView` / `String.charCodeAt|fromCharCode` / `SubtleCrypto` / `getRandomValues` / `wasm_call` / `encodeURIComponent` / `btoa` / `net_sink` 全部数据形态边界；
   - 锁定算法精确起止区间 `[start_seq, end_seq]`，并记录输入明文模板与随机源（IV / Nonce / 时间戳）。

### 第 3 步：按区间拉取操作数真值 / Wasm 内存映射
- **纯 JS / JS VM 算法**：
  - 调 `slice_algo_trace(since_seq=start_seq, until_seq=end_seq, mode="ops_and_io", filter_vm_noise=true)`；
  - `filter_vm_noise=true` 自动折叠 `SwitchOnSmiNoFeedback` 与相邻 `sp++` 调度噪声；
  - 可按需加 `op_filter`（如 `["BitwiseXor", "BitwiseAnd", "ShiftLeft", "ShiftRightLogical", "Math.imul", "GetKeyedProperty", "SetKeyedProperty"]`）直看常数（如 `0x9e3779b9`、`0x01000193`）、S-Box 查表与 64 位 BigInt 运算；
  - 需要看局部源码上下文时，用记录自带的 `func_id` 配合 `get_script_source(func_id=...)` 或 `get_func_dict` 辅助对照。
- **Wasm 算法**：
  - 先调 `slice_algo_trace(since_seq=start_seq, until_seq=end_seq, mode="wasm_io")` 查看导出函数 `mem_snapshots`（`arg_index`、`ptr`、`pre_hex`、`post_hex`、`changed`、`diff_bytes`），确认输入/输出缓冲区映射；
  - 确认核心变换在 Wasm 内后，再按需查 `get_wasm(what="meta"|"insns"|"modules")` 定位具体 `func_index` 还原算法。

### 第 4 步：编写纯算代码并双层验算
交付结构极简，只需：
```text
任务目录/
├── algo.py（或 algo.js / algo.go）  # 干净独立的纯算实现，导出 get_xxx(input)
├── test.py                          # ① 同输入逐字节对拍校验  ② 新输入真实请求验收
├── param_info.md                    # 算法输入/输出格式、关键常数与验证口径（按需）
└── 补环境进展清单.md                 # 简明记录关键 seq 区间、已还原环节与验算结果（长任务续跑用）
```

---

## 三、仅有的 3 条轻量原则

1. **锚点先行，不盲扫全量运算符**：始终先用 `mode="anchors"` / `mode="wasm_io"` 圈定精确 `seq` 区间，再拉 `mode="ops_and_io"`，避免海量无关运算淹没上下文。
2. **同输入逐字节对拍（硬验收）**：先喂入 Trace 中记录的**同一组真实输入（明文 + 真实时间戳 / IV / Nonce）**，验证纯算代码产出的中间态与最终输出和 Trace 抓包**逐字节 100% 一致**（推荐跨 2 组不同会话输入复验，排除常数/盐值写死）。
3. **反假完成底线**：严禁把历史密文、旧 token 或旧成功响应写死进代码，严禁运行时读取 `trace_root` 文件；最终由 `test.py` 用实时生成的新参数发真实请求拿到目标业务放行。
