# 工具职责边界与材料使用规范

本 skill 明确划分以下四层工具边界，禁止越界混用或互相替代：

---

## 1. TraceChrome MCP（浏览器侧唯一真值与抓包取证层）

TraceChrome MCP（`v0.5.0`）提供 **32 个工具**，直接驱动内核插桩版 Chromium `149.0.7796.0`（`Chromium.app`）并读取结构化落盘日志，承担以下全部浏览器侧职责：
- **请求链与报文基线**：`get_http_flows`（分离执行 Realm 与创建者 Realm）/ `get_request_detail`（内核 `URLLoader` 无侵入抓包，支持 16MB 压缩体自动解压与 `body="save"` 落盘，精确关联 `origin_pid` 与 `origin_call_id`）+ `get_websocket_handshakes` / `get_websocket_frames`。无需额外依赖第三方代理抓包软件。
- **JS 调用链、分支回溯与源码定位**：`get_summary`（含 `realms` 与 `worker_instances`）/ `list_scripts`（`1→N` 溯源）/ `get_call_tree` / `get_call_detail`（支持 `direction="ancestors"|"both"` 分支前回溯与 root `scheduled_by`）/ `get_roots` / `get_root_causes` / `get_exceptions` / `get_func_dict` / `get_script_source`（支持 `byte_range` 与 `around_col`）/ `snapshot_scripts` / `diff_sessions`。
- **DOM/BOM 真值、二进制样本与状态机专查**：`get_api_footprint`（支持 `include_workers_of` 合并 Worker 读取与 `cursor` 分页）/ `get_messages`（严格通道+`failed_attempts`+`sender_call_id`/`receiver_task_id`）/ `get_records`（60+ 宿主值对象、`value_type`/`arg_types`/`argObjs`/`argBuffers`、`object_lineage`、`context_state`、`draw_sequence_id`、`rejected_reason`/`exception_detail`）/ `get_blob`（解码 `blobs/*.bin`）/ `get_canvas_sequences`（Canvas 2D / WebGL / WebAudio 读回序列）/ `get_decision_probe`（决策前宿主+Worker 读取窗口）/ `get_wasm`。
- **受控降级分支采证**：`browser_navigate(preload_script=...)` 通过 CDP `Page.addScriptToEvaluateOnNewDocument` 在页面脚本运行前注入受控前序脚本（用于主动触发降级/交互分支采集决策路径，**严禁将 `preload_script` 或浏览器自动化用于最终交付**）。

**边界约束**：
- 使用任何 trace（无论是当轮新采还是历史目录）前，必须核对其与当前目标页面、账号/会话状态、资源版本、触发动作是否匹配。
- “对齐 trace”只表示对齐**被目标链路证明有因果作用**的环境约束，不表示盲目复刻所有观测字段、时间戳、随机数或 trace 引起的卡顿间隔。
- **禁止**把 TraceChrome 浏览器当成最终运行环境去替代本地 `code.js` 参数生成；**禁止**把 trace 中的旧参数、旧 token 或旧成功响应写死进交付代码。

---

## 2. `assets/rtproxy.js`（本地 Node 补环境轻量缺口观察层）

`assets/rtproxy.js` 是随本 skill 打包的只读 Node 代理底座，进入项目时必须复制到任务目录 `assets/rtproxy.js` 并以相对路径引用（`require("./assets/rtproxy.js")`）。

提供四项核心能力：
- `rtwatch(obj, name)`：对明确的基础 DOM/BOM 宿主对象挂轻量 Proxy（`get`/`set`/`has`/`ownKeys`），及时暴露当前 Node 执行路径触达的未补属性与检测面；
- `proxylog.jsonl`：每次运行 `node code.js` 覆盖清空、按严格递增 `seq` 实时追加完整原始代理事件（多 runtime 时用环境变量 `PROXYLOG_PATH` 指定固定文件名，如 `proxylog.sign.jsonl`）；
- `rt_log(...)` / `rt_loginfo`：在宿主方法内部显式打印关键入参（关闭控制台刷屏可设 `rt_loginfo = false`，不影响 `proxylog.jsonl` 写入）；
- `fun_to_native(fn)`：基于 `WeakMap` 的无痕 `Function.prototype.toString` 保护（不在函数对象上挂任何可被 `Object.getOwnPropertySymbols` 检出的属性）。

**边界约束**：
- `proxylog.jsonl` **只用于发现本地缺口（`candidate_gap`），不是浏览器真值来源**；准备写入 `code.js` 的值与外观必须回到 TraceChrome 证据核实。
- **只代理明确宿主对象**（`window`/`document`/`location`/`navigator`/`screen`/`history`/`storage`/`performance` 及目标链路继续读取的直接返回对象），禁止把 Proxy 包成全局 VM 外壳，禁止污染 Node 内置定时器/Promise/require 或目标 JS 内部对象。
- **代理形态不可变**：不得为“降噪”擅自修改项目内 `assets/rtproxy.js` 的 trap 逻辑、跳过/抽样写 `proxylog.jsonl` 或改成空壳；如需降噪分析，在 `proxylog.jsonl` 落盘后用独立脚本筛选聚合视图。

---

## 3. 辅助专用资产（按需启用）

- `assets/native_to_string.js`：独立 `WeakMap` 原生函数字符串保护模块（已内置集成于 `assets/rtproxy.js`，亦可单独引用）。
- `assets/node-v8-undetectable-addon/`：原生 V8 C++ 插件（调用 `v8::ObjectTemplate::MarkAsUndetectable()`），仅在目标明确检测 `typeof document.all === "undefined"` 且 `Boolean(document.all) === false` 时按需编译启用。
- `assets/captcha_vision_recognize.py`：OpenAI-compatible 视觉识别脚本，仅负责验证码图片层的坐标/角度/格位识别，不替代验证码协议、行为证明或最终业务验证。
- `scripts/trace_query.py`：本地超大 `.jsonl` 离线检索工具（`index / search / range / get`），仅做无损取证，不做自动补环境决策。

---

## 4. `code.js`（或 `runtime/*.code.js`）与 `test.py`（最终交付层）

- **`code.js` / `runtime/*.code.js`**：
  - 负责固定大区宿主环境补全、`// 目标js` 原始逻辑及稳定导出入口 `get_参数名(input)`；
  - 禁止在 VMP / 解释器 / opcode handler 内部插装、下探针或改写算法逻辑；
  - 禁止运行时读取 `trace_root` 日志或抓包文件。
- **`test.py`**：
  - 负责通过 Node 子进程/桥接调用 `code.js` 实时取值，组装完整请求面（Header/Cookie/Query/Body/前置请求/重定向/代理），发起真实请求并按最终业务口径验收；
  - 请求失败时，优先做 **`test.py` 实际请求 vs TraceChrome `http_packet` 的请求面 diff**，排除 Header/Cookie/前置态偏差后再决定是否继续补环境。
