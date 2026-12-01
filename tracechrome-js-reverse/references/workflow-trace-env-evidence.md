# 工作流程：阶段 4-6（证据链抽取与 Node `rtproxy.js` 补环境闭环）

进入本阶段的前提是阶段 3 门禁已通过。本阶段固定在 Node.js 中围绕目标产出边界构建 `code.js`（或 `runtime/*.code.js`），使用本 skill 随包的 `assets/rtproxy.js` 做本地缺口观察，并全部回到 **TraceChrome 会话证据**核实真值与语义。

---

## 阶段 4.0：从 TraceChrome 抽取检测证据链

修改 `code.js` 前，先基于 TraceChrome MCP 抽取目标链路实际触达的检测面，形成结构化证据记录（写入 `补环境进展清单.md`），避免凭空臆测：

- **DOM/BOM 直接读写、方法调用、对象展开、CSS 拦截器**：
  `get_records(log="domtrace", filters={"pid": <pid>, "origin_call_id": <call_id>}, mode="raw")`（或按 `interface` / `member` 过滤）。
  - 注意：`Location`、`DOMRect`、`TextMetrics`、`RTCIceCandidate`、`PerformanceEntry`、`Screen`、`ValidityState` 等值语义宿主对象已在 `run.jsonl` 的 `value` 中直接展开；`NodeList`、`HTMLCollection`、`DOMTokenList`、`CSSRuleList`、`StyleSheetList` 等已带 `entriesSnapshot`。
- **反射面检测（`getOwnPropertyDescriptor` / `getPrototypeOf` / `ownKeys`）**：
  `get_records(log="jscall", filters={"pid": <pid>, "type": ["reflect"]}, mode="raw")`
- **被吞掉的探测异常**：
  `get_records(log="jscall", filters={"pid": <pid>, "type": ["exception_throw"]}, mode="raw")`
- **动态脚本求值与返回值**：
  `get_records(log="jscall", filters={"pid": <pid>, "type": ["eval_call"]}, mode="raw")`
- **同轮状态与熵源**：
  分别查 `log="cookie"`、`log="storage"`（含 `storageOps` 与 `origin_call_id`）、`log="event"`、`log="entropy"`（`Date.now` / `performance.now` / `Math.random` / `crypto.getRandomValues`）。

每条关键证据至少明确：
- `evidence_id`、`trace_channel`（`domtrace|jscall|cookie|storage|event|entropy|wasm`）、`pid`、`seq`/`origin_call_id`
- `target_object`、`target_member`、`operation`（`get|set|call|construct|reflect|exception`）
- `detect_class`（`direct_property_read` / `method_call_semantics` / `descriptor_check` / `ownkeys_enumeration` / `prototype_chain_check` / `native_tostring_check` / `object_tostringtag_check` / `getter_setter_check` / `realm_identity_check` / `async_event_check` / `fingerprint_surface_check` / `state_cookie_storage` / `request_boundary` / `exception_semantics`）
- `env_region`（落位大区：`window` / `document` / `location` / `navigator` / `screen` / `history` / `storage` / `performance` / `event_worker_async` / `fingerprint` / `network` / `binding`）
- `status`（`candidate_gap | confirmed | patched | verified | evidence_gap`）

---

## 阶段 4.1：项目本地 `assets/rtproxy.js` 初始化门禁

1. 检查任务目录是否存在 `assets/rtproxy.js`；若不存在，从本 skill 的 `assets/rtproxy.js` 复制一份到任务目录 `assets/rtproxy.js`。
2. `code.js` / `runtime/*.code.js` 只能以相对路径引用本地副本（`require("./assets/rtproxy.js")` 或 `require("../assets/rtproxy.js")`），严禁引用 skill 安装目录的绝对路径。
3. 严禁修改项目副本的代理 trap 逻辑、跳过事件或改变 `proxylog.jsonl` schema；如需关闭终端打印只设 `setLogInfo(false)`（或 `rt_loginfo = false`），原始事件仍完整落盘至 `proxylog.jsonl`。
4. 多 runtime 入口项目通过 `process.env.PROXYLOG_PATH` 指定固定文件名（如 `proxylog.sign.jsonl`、`proxylog.captcha.jsonl`），每次启动覆盖清空。

---

## 阶段 4.2：固定宿主大区与 `code.js` 骨架顺序

严格遵守“**只定义一次，只填充不换壳**”原则，`code.js` 必须按以下顺序组织：

```js
// 1. 加载项目本地代理底座（初始化 proxylog.jsonl、rtwatch、rt_log、WeakMap fun_to_native）
const { rtwatch, rt_log, fun_to_native, setLogInfo } = require("./assets/rtproxy.js");
setLogInfo(false); // 原始事件始终写入 proxylog.jsonl，终端保持干净

// 2. 共享 helper 区（只放工厂/工具函数，不写死具体宿主实例值）
// 3. 构造器 / 原型链 / Symbol.toStringTag 模板收口区（参考 references/prototype-chain-template.md）
// 4. 固定宿主对象大区（每区写 1-3 行备注说明职责与证据来源；在对象字面量内直接填已证实字段/方法，
//    每个方法定义后立即在同一大区调用 fun_to_native(fn)，禁止后面重新赋值换壳）：
//    - location 区
//    - navigator 区
//    - screen 区
//    - history 区
//    - storage 区（localStorage / sessionStorage）
//    - performance 区
//    - document 区（若命中 typeof document.all === 'undefined'，按需加载 node-v8-undetectable-addon）
//    - window / globalThis 绑定区（只在此区挂载 window/self/top/parent/globalThis 别名）
//    - event / worker / network / fingerprint 区（仅目标链路触达时按证据建立）

// 目标js
// （固定可验证版本的目标 JS 原逻辑，严禁在目标 JS / VMP 内部插装或下探针）

// 稳定导出入口
function get_<参数名>(input) { ... }
```

---

## 阶段 5-6：目标出值优先的最小补环境迭代闭环

```text
运行 node code.js（固定输入）
  → 观察异常栈与当前轮 proxylog.jsonl 中的 undefined/missing/call/has/ownKeys 缺口
  → 仅筛选阻塞当前执行推进或影响目标产出的候选缺口（candidate_gap）
  → 回到 TraceChrome MCP（get_records / get_call_detail）确认真实浏览器存在性、值、descriptor、prototype 与缺失外观
    • 真实浏览器存在 → 按证据补入对应大区 + 紧跟 fun_to_native
    • 真实浏览器不存在 → 保持缺失外观，绝不乱补
  → 优先让目标 JS 走到目标产出边界（参数返回 / 请求体组装 / Worker 返回值）
  → 一旦能实时出值，立即转入 test.py 做真实请求面 diff 与接口验证，不要在出值前扩补无关浏览器对象
  → 每次闭环结束更新 补环境进展清单.md（Checkpoint）
```

### 高危检测点处理规范
- **动态 JS 固定**：目标参数由动态 JS 生成时，先从 TraceChrome `jscall/script_*.js` 或 `eval_*.js` 固定当前可验证版本到本地 `code.js`，收敛出值后再在 `test.py` 联调动态下发。
- **iframe / Worker / MessagePort**：必须按 TraceChrome `context_init`（`frame_token` / `parent_frame_token`）与 `event` 证据还原身份关系与异步派发，禁止手写猜测式同步假回调。
- **具体 Web API 语义**：确认需要补某个具体对象（如 `Canvas`、`WebGL`、`AudioContext`、`Storage`、`Location`、`URL`、`Crypto`）时，先查阅 `references/env-object-knowledge-base.md` 及 `references/env-objects/<topic>.md` 对齐标准语义，再用 TraceChrome 真值填充。
- **WebAssembly**：命中 `.wasm` 时先读 `references/wasm-handling-checklist.md` 并用 `get_wasm()` 确认 imports/exports 与胶水层宿主依赖，绝不修改 `.wasm` 二进制。
