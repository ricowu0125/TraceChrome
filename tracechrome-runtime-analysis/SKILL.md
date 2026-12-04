---
name: tracechrome-runtime-analysis
description: >-
  仅用于 Web 客户端运行时分析、请求签名/设备遥测参数（如 h5st、a_bogus、sensor_data）、
  前端人机校验交互流（Turnstile、滑块、点选等）与登录/WebSocket 协议的本地复现任务——
  支持三条路线：本地 Node 补环境（assets/rtproxy.js + code.js）、可选 Python iv8（code_iv8.py）
  或纯算还原（基于 algo 档 + slice_algo_trace 还原独立 algo.py/algo.js），并交付可独立验证的 test.py。
  注意：本 skill 与 TraceChrome MCP 完全解耦；若只是单纯调用 trace / TraceChrome MCP
  打开网页、抓包、查看日志、排查问题或测试浏览器功能（无需做本地复现或纯算还原），请勿加载本 skill。
---

# Skill: TraceChrome 浏览器运行时分析、本地宿主复现与纯算还原

本 skill 面向 **Web 安全研究与客户端运行时技术分析**，将 **TraceChrome MCP（Chromium 内核级执行追踪层）** 与 **三条本地复现路线（路线 A 默认 Node 补环境 `code.js`；路线 B 可选 Python `iv8` `code_iv8.py`；路线 C 纯算还原 `algo.py`/`algo.js`）** 结合，覆盖 5 类技术研究场景：

- `signature`：请求签名、摘要、编码与环境遥测参数分析（如 `h5st`、`a_bogus`、`black_box`、`sensor_data`）
- `captcha`：前端人机校验与多阶段挑战交互流分析（Turnstile、reCAPTCHA、滑块、旋转、点选、九宫格、行为校验及凭证流转）
- `hybrid`：人机校验凭证 + 请求签名/摘要参数组合协议链
- `full_flow`：从前置挑战、交互校验、请求签名、登录态业务流或 WebSocket 长连接直至最终协议响应的端到端研究
- 多目标场景：同一研究项目包含多个签名模块、校验子链或独立 JS runtime，拆分为 `runtime/*.code.js`

---

## 一、核心硬门禁（优先级高于所有流程推进）

### 1. 进展清单硬门禁（`补环境进展清单.md`）
- 除确定任务目录与读取本 skill 外，**第一步必须先查找并读取 `补环境进展清单.md`**（若旧项目叫 `补环境进展.md`，同步至 `补环境进展清单.md`）。
- 续跑任务优先信任清单中的已确认结论，不重复全量盘点；未读清单前不得修改 `code.js` / `runtime/*.code.js` / `test.py`。
- 每次完成“修改 → 运行验证 → 定性”闭环、确认新证据、发现证伪路线或准备交付/暂停前，**必须同轮重写更新 `补环境进展清单.md`**（保留当前真实状态与已证伪路线，删除过期项，不写流水账）。

### 2. 反假完成门禁（最高优先级）
- **绝对禁止**把 TraceChrome 抓到的历史参数、token、`captchaBody`、密文、旧 `cf_clearance` 或成功响应体复制到 `code.js` / `test.py` 中冒充本地生成结果。
- **绝对禁止**让交付版 `code.js` / `test.py` 在运行时读取 `trace_root` 日志或旧抓包文件来产出参数或响应（若仅做离线回放，必须明确标为 `dry_run / offline_replay`，不得宣称完成）。
- **完成唯一口径**：当前 `node code.js`、`python3 code_iv8.py` 或纯算 `algo.py`/`algo.js`（含 `runtime/*`）按显式输入**实时产出**目标值，且 `test.py` 用该实时值发出**真实请求并拿到目标业务放行响应**（纯算路线须先通过 Trace 同输入逐字节对拍；验证码任务必须验证后续业务接口真正放行，不能只看校验接口返回成功；若使用 `iv8`，`add_resource`/`page.load.resources` 仅可注入静态脚本或当轮实时前置响应，严禁写死历史响应）。

### 3. 反浏览器自动化替代交付门禁
- **允许**：使用 **TraceChrome MCP**（`browser_start` / `browser_navigate` / `eval_js` / `wait_for` / `browser_stop`）采集真实浏览器 trace 证据、验证页面状态和提取动态脚本。
- **禁止**：把 TraceChrome 浏览器、Playwright、Puppeteer、Selenium 等自动化跑出的实时参数、页面结果或自动化脚本当作最终交付物替代本地 `code.js` + `test.py`。

### 4. 反 VMP 内部插装与字节集 Diff 禁令（仅适用于 Node / `iv8` 补环境路线；纯算还原路线不适用）
- 在 **Node / `iv8` 补环境路线**下，禁止在 VMP / VM 解释器 / opcode handler 内部插装、下探针、加 Proxy 或改写原脚本逻辑，也不做密文字节差分；只做外部请求面与宿主语义边界对比。
- 若选择 **路线 C（纯算还原）**：直接使用 TraceChrome `algo` 档 + `slice_algo_trace` 读取内核级操作数真值、S-Box 查表与 Wasm 线性内存快照，按 `references/pure-algo-workflow.md` 直接重建干净纯算代码并用同输入逐字节对拍即可，不受补环境重约束限制。

### 5. 路线选型与补环境门禁（`rtproxy.js` / `fun_to_native` 等仅适用于补环境路线）
- **三路线选型原则**：
  - **路线 A（默认 · Node 补环境 `assets/rtproxy.js` + `code.js`）**：适合直接运行原始目标 JS、需全源码透明可控的常规/中度场景；
  - **路线 B（可选 · Python `iv8` `code_iv8.py`，见 `references/iv8-runtime-guide.md`）**：适合强依赖密集 WebIDL 原型链/receiver 校验、重度 DOM/CSSOM 与 HTML 流式生命周期的场景；
  - **路线 C（可选 · 纯算还原 `algo.py`/`algo.js`，见 `references/pure-algo-workflow.md`）**：适合算法边界清晰或用户明确要求纯算/无浏览器宿主依赖的场景——只需遵守 `pure-algo-workflow.md` 的 3 条轻量原则（锚点先行、同输入逐字节对拍、反假完成），无需套用下方补环境细则。
- **目标出值优先（补环境路线）**：阶段 4-6 的首要目标是让目标 JS 在本地走到产出边界（函数返回 / 构造请求体 / Worker 返回值），不要在出值前泛补完整浏览器或无关指纹面（`canvas`/`webgl`/`audio`/`font` 等仅在目标链路确有读取且阻塞验证时补）。
- **代理副本与防篡改（Node 路线）**：补环境前必须将本 skill 的 `assets/rtproxy.js` 复制到项目目录 `assets/rtproxy.js`，`code.js` / `runtime/*.code.js` 只能以相对路径 `require("./assets/rtproxy.js")` 引用项目副本；不得擅自改写代理的观察逻辑或抽样丢弃 `proxylog.jsonl` 事件（关闭控制台刷屏可设 `rt_loginfo = false`）。
- **补入双证原则**：本地 `proxylog.jsonl` / `iv8 debug` 监控日志 / 报错仅产生**候选缺口（`candidate_gap`）**；每个准备写入 `code.js` 或 `iv8 environment` 的环境值、descriptor、prototype、异常外观和缺失外观，必须回到 **TraceChrome 会话证据**确认真实存在性与因果作用（浏览器不存在的字段保持缺失外观，不得凭空乱补）。
- **无痕 native 外观**：Node 路线中每个补出的宿主方法、getter/setter、构造器都必须立即在所在大区用 `fun_to_native(fn)`（基于 `WeakMap`，不挂任何可枚举或 Symbol 属性）做 `Function.prototype.toString` 保护；`iv8` 路线中少量定向 JS 补丁使用 `__iv8__.wrapNative(fn, name)`。
- **时间/轨迹不强复刻**：Trace 日志中的耗时/卡顿属于观测扰动，默认只作顺序证据；仅在证据证明交互轨迹进入证明字段时，按事件类型顺序、点数量级和速度形态生成，不逐点复刻。

---

## 二、工具分工与 TraceChrome MCP 取证准则

```text
TraceChrome MCP（v0.8.0，36 个工具，Chromium 149 内核级异步无阻塞取证 + 跨进程原子写盘 + 纯算级操作数/Wasm 内存追踪；默认有头模式，日志默认落盘 ~/Downloads/TraceChromeLog/）
  ├─ 采集控制：browser_start（多 Agent 并发隔离、默认 profile=full & headless=false；纯算档 profile=algo 自动禁用 V8 JIT 防逃逸；支持 MOZ_DOM_ALGO_*/WASM_MEM_BYTES/JSCALL_ASYNC）/ browser_navigate（preload_script）/ eval_js / wait_for / set_trace_config / browser_stop（固定预算汇总 + action_completed）
  ├─ 网络报文：get_http_flows（request_kind + correlation_confidence + url_regex + Realm 分离 + fields/where）/ get_request_detail（响应 body + 独立 request_body: text|base64|none|save + 显式截断元信息 + encrypted_body 自动识别）/ get_websocket_handshakes / get_websocket_frames
  ├─ 调用与源码：get_summary（流式 O(1) 内存 + v2 侧车缓存 + algo/entropy source_histogram + degraded 标记）/ get_call_tree（roots_only）/ get_call_detail（ancestors 简写 + include_exceptions）/ get_calls_by_func（按 func_id 查全部调用与聚合）/ get_func_dict / list_scripts（parent_document_url/context_id/trigger_func_id）/ get_script_source（byte_range & around_col）
  ├─ 算法纯算切片与高阶聚合：slice_algo_trace（按 request_key / sink_seq_id 倒推切片，anchors 编解码边界 / ops_and_io 带操作数值运算符与 S-Box 查表 + VM 分发去噪 / wasm_io Wasm 线性内存前后快照）/ get_api_footprint（include_workers_of + cursor）/ get_object_detail（离线宿主对象血缘/reflect/WebIDL 成员与 coverage 声明）/ search_all（跨全部 8 类日志流式正则检索 + export_path 导出）/ get_roots / get_root_causes / get_exceptions / diff_sessions / get_messages / snapshot_scripts
  ├─ 二进制与状态机专查：get_blob（list/min_nonzero/verify_sha256 + 12 dtype 解码）/ get_canvas_sequences（Canvas 2D / WebGL / WebAudio 读回序列，分离 canvas_object_id 与 context_object_id）/ get_decision_probe（默认 detail=summary 不溢出 + exclude + args_path/args_equals + after_window_size）
  └─ 全通道真值：get_records（流式 + seq 字节索引跳转 + 稀疏过滤游标推进 + algo 通道 + Promise registered_by_call_id/async_origin_call_id）+ get_wasm（含导出函数入参/出参线性内存前后快照 mem_snapshots）

本地复现层（三条路线按目标特点与用户要求任选其一）
  ├─ 路线 A（默认 · Node 补环境）：assets/rtproxy.js（rtwatch + rt_log + proxylog.jsonl + WeakMap fun_to_native）
  │  + assets/node-v8-undetectable-addon（按需）→ 产出 code.js（或 runtime/*.code.js）
  ├─ 路线 B（可选 · Python iv8 补环境）：iv8.JSContext（C++ 原生 V8 + BOM/DOM/CSSOM + 流式 page.load + debug 监控）
  │  → 产出 code_iv8.py（或 runtime/*.iv8.py）；详读 references/iv8-runtime-guide.md
  └─ 路线 C（可选 · 纯算还原）：TraceChrome algo 档（自动关 JIT）+ slice_algo_trace（anchors 定界 → ops_and_io/wasm_io 取真值）
     → 直接还原独立 algo.py / algo.js / algo.go（无浏览器宿主依赖、轻约束）；详读 references/pure-algo-workflow.md

最终交付物（任务目录）
  ├─ code.js / code_iv8.py / algo.py（或多模块 runtime/*）  # 补环境或纯算实现 + 稳定导出 get_xxx(input)
  ├─ assets/rtproxy.js                                      # 仅路线 A（Node 补环境）需要
  ├─ test.py                                                # 真实请求编排、会话状态管理与业务放行验证（纯算含同输入对拍）
  ├─ param_info.md                                          # 参数规格、所选路线说明、入口与验证口径（按需）
  └─ 补环境进展清单.md                                       # Checkpoint 状态文件（长任务续跑用）
```

### TraceChrome MCP 快速取证规则
1. **强风控/Turnstile/WebGPU 站点首采起手式**：
   ```json
   {
     "url": "https://target.example/",
     "trace_profile": "full",
     "headless": false
   }
   ```
   - `headless` 默认即为 **`false`**（有头真机模式，启用硬件 GPU 且不传 `--headless`，确保 **`navigator.webdriver === false`**；仅在特殊无头/CI 场景才显式传 `headless: true`）；支持多 Agent 并发共用同一 HTTP MCP 服务（按 `Mcp-Session-Id` 自动隔离各自浏览器会话，互不串台）；
   - `trace_profile: "full"` 一次采集全部通道（DOM + 60+ 宿主值对象展开 + 精确 `value_type`/`arg_types`/`argObjs`/`argBuffers` + TypedArray/Float16/Float32 解码与 `blobs/` 内容寻址落盘 + `Error`/`DOMException` `{name, message, code}` + Promise 全生命周期 `call_seq`/`promise_id` + 函数级 `jscall` 字典与调用树 + 16MB `http_packet` 自动解压 + `entropy` 熵源 + `exception_throw` 含被 `try/catch` 吞掉的异常 + `storage`/`cookie`/`event`/`wasm`/`websocket`）。
   - **热循环折叠与 Blob 落盘调优**：默认单函数非顶层调用超过 `320` 次会折叠为 `call_aggregate`（顶层根调用永不折叠，内部副作用零丢失），需要深看高频函数时传 `{"MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT": "5000"}`（或 `"0"`）；二进制缓冲区（Canvas 像素/Audio 样本/Crypto 摘要/WebGL `readPixels`/OPFS 等）默认单文件 `≤ 4MB` 自动落盘至 `blobs/`，可通过 `MOZ_DOM_TRACE_BLOB_MAX_BYTES` 调整。
   - **主动触发降级/交互分支采证**：若浏览器自动通过而本地 Node 进入交互分支，可用 `browser_navigate(url="...", preload_script="...")` 在页面脚本执行前注入受控宿主替换脚本触发交互分支，再用 `get_decision_probe` + `get_call_detail(direction="ancestors")` 定位真实决策读取面与决策函数（`preload_script` 仅用于采证，严禁用于交付）。
2. **小输出优先（禁止盲扫大日志）**：遵循 `get_summary()`（查看全通道、`http_packet`、`realms` 与 `worker_instances`）→ `get_api_footprint(include_workers_of=..., limit_per_realm=200)` / `get_records(mode="aggregate")` / `list_scripts` / `get_exceptions(dedupe=true)` / `get_http_flows(fields=[...])` → 单条 `get_call_detail(direction="both"|"ancestors")` / `get_request_detail(body="text"|"save")` / `get_script_source(byte_range/around_col)` / `get_blob(full_ref, format="typed", dtype=...)` / `get_canvas_sequences` / `get_decision_probe`。Canvas 像素、Audio 样本、FontFace reject 文案、Crypto 摘要均已在 trace 与 `blobs/` 中完整留存，**无需再手工去浏览器重放取值**。对超大本地目录也可用 `scripts/trace_query.py` 做 `search / range / get` 无损复取。

---

## 三、标准执行闭环

```text
0. 读取/初始化 补环境进展清单.md（续跑直接从上次 checkpoint 恢复）
1. 盘点本地文件与目标说明（target_info.md / param_info.md / 目标.txt）→ 判定任务类型
2. （可选）若遇到多段挑战、跨域 iframe、Cookie 注入、人机校验或 WS 等复杂结构，速览 references/runtime-architecture-patterns.md 避开架构盲区（禁止套用任何历史字段值）
3. 通过 TraceChrome MCP（或已有 trace_root）还原完整请求链、目标 JS、动态 eval、入参、生成入口与成功口径
4. 选择本地宿主引擎并初始化工程：
   - Node 路线（默认）：复制 assets/rtproxy.js 到任务目录，按固定宿主大区建立 code.js（// 目标js 分界 + get_xxx(input)）
   - Python iv8 路线（可选，见 references/iv8-runtime-guide.md）：校验 `import iv8` 与 `get_defaults()`，按 Trace 证据构建 environment + page.load/eval 建立 code_iv8.py（get_xxx(input)）
5. 进入最小补环境迭代闭环：
   运行 code.js / code_iv8.py → 看异常与 proxylog.jsonl / iv8 debug 缺口
   → 用 TraceChrome get_records / get_object_detail / get_call_detail / get_func_dict 回证真实浏览器外观与返回值
   → 按最小差异补入对应大区（Node 紧跟 fun_to_native）或 environment / wrapNative（iv8）
   → 一旦能出值立刻用 test.py 发真实请求做请求面 diff 验证
   → 更新 补环境进展清单.md（checkpoint）
6. 若为验证码任务，调用 assets/captcha_vision_recognize.py 做图片层识别，并走完“初始化→题面→校验→凭证注入→原业务放行”闭环
7. 收敛验证、清理临时诊断代码并交付 code.js（或 code_iv8.py）/ test.py / param_info.md / 补环境进展清单.md
```

---

## 四、按需阅读模块索引（不要一次性全量加载）

按当前所处阶段只读对应文档：

### 核心取证与工具规范
- `references/tracechrome-mcp-tools.md`：TraceChrome MCP `v0.8.0` 36 工具用法、8 档 `trace_profile`（含 `algo` 纯算档）、`slice_algo_trace` 倒推切片、`extra_env` 调优、`get_object_detail` 离线对象详情、60+ 宿主对象与 `blobs/` 二进制解码、`trace_root` 目录结构与大日志无损取证（`search/range/get`）
- `references/tool-boundaries.md`：TraceChrome MCP、`rtproxy.js` / `iv8`、`code.js` / `code_iv8.py`、`test.py` 之间的严格职责边界
- `references/iv8-runtime-guide.md`：**可选 Python `iv8`（社区版，C++ V8 + BOM/DOM/CSSOM）运行时接入、选型矩阵（Node vs `iv8`）、Trace 证据映射闭环与能力边界止损规则**
- `references/pure-algo-workflow.md`：**可选纯算还原路线（`algo` 档 + `slice_algo_trace` 极简 4 步闭环、仅 3 条轻量原则、同输入逐字节对拍，不受补环境重约束限制）**
- `references/scope-rules.md`：任务作用范围与文件改动边界
- `references/progress-checklist.md`：`补环境进展清单.md` 的标准结构与 Checkpoint 写法

### 分阶段工作流
- `references/workflow-input-baseline.md`：阶段 0-3（续跑恢复、任务盘点、目标分类、VMP/版本风险评估与请求链基线）
- `references/workflow-trace-env-evidence.md`：阶段 4-6（证据链抽取、宿主大区落位、Node `rtproxy.js` 补环境迭代闭环）
- `references/workflow-codejs-verify-escalate.md`：阶段 7-11（`code.js` 收敛、`test.py` 真实请求联调、失败归因、升级诊断与交付）
- `references/workflow-payload-evidence-gate.md`：密文/payload 外部边界诊断门禁
- `references/workflow-fingerprint-profile-switching.md` & `references/workflow-noise-experiments.md`：指纹配置切换与降噪对照实验
- `references/param-pause-notes.md`：`param_info.md` 模板、暂停边界与关键注意事项

### 专项场景（命中时读取）
- **客户端运行时架构速查（按需）**：`references/runtime-architecture-patterns.md`（6 类前端保护与协议架构技术要点，去历史值偏置；默认先走通用 TraceChrome 因果链，遇架构盲区时速览）
- **全验证码与挑战**：`references/workflow-captcha-chain.md`、`references/workflow-captcha-unified.md`；按题型选读 `workflow-slider-captcha.md`（滑块/旋转）、`workflow-click-grid-behavior-captcha.md`（点选/宫格/行为/隐形）、`captcha-env-matrix.md`、`captcha-failure-taxonomy.md`、`captcha-vision-guidelines.md`、`captcha-artifact-schema.md`、`trace-captcha-artifact-extraction.md`
- **登录态状态型业务流**：`references/workflow-stateful-business-flow.md`
- **WebSocket / 长连接协议流**：`references/workflow-websocket-business-flow.md`
- **WebAssembly 目标**：`references/wasm-handling-checklist.md`

### Node 补环境标准与 DOM/BOM 对象语义库
- `references/environment-structure.md`：`code.js` 固定宿主大区组织模板（`window`/`document`/`location`/`navigator`/`screen`/`history`/`storage`/`performance`）
- `references/environment-hard-standards.md`、`references/environment-detection-checklist.md`、`references/prototype-chain-template.md`：原型链、descriptor、检测面与 `document.all` / iframe / Worker 验收硬标准
- `references/env-object-knowledge-base.md`：具体对象补入时按需查阅 `references/env-objects/*.md`（21 份标准 Web API 语义卡）

### 随包可执行资产
- `assets/rtproxy.js`：Node 补环境只读代理底座（含 `proxylog.jsonl`、`rtwatch`、`rt_log`、`WeakMap` 版 `fun_to_native`）；使用前复制到任务目录 `assets/rtproxy.js`
- `assets/native_to_string.js`：独立 WeakMap `Function.prototype.toString` 保护模块
- `assets/node-v8-undetectable-addon/`：原生 V8 `MarkAsUndetectable()` 扩展（解决 `typeof document.all === 'undefined'` 检测）
- `assets/captcha_vision_recognize.py`：OpenAI-compatible 视觉 API 验证码图片识别脚本
- `scripts/trace_query.py`：离线超大 Trace JSONL 的 `index / search / range / get` 无损检索工具
