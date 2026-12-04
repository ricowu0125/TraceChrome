# 可选本地运行时：`iv8`（Python 原生 V8 + C++ 浏览器环境）接入与选型指南

本 skill 支持**双本地运行时引擎**：
- **默认引擎：Node（`code.js` + `assets/rtproxy.js`）**——全源码透明可控、轻量、易独立交付、无闭源黑盒；
- **可选引擎：Python `iv8`（`code_iv8.py` + `iv8.JSContext`）**——基于 [HanZzzzz000/iv8](https://github.com/HanZzzzz000/iv8)（Python 原生 V8 扩展，在 C++ 层实现 BOM/DOM/CSSOM/Event/WebCrypto/Canvas 等标准接口与流式 HTML 解析），适合重度 WebIDL/DOM/生命周期依赖的复杂前端运行时场景。

> **核心原则**：`iv8` 只是**本地执行宿主层**的可选替代（与 Node 处于同一职责层），**不替代** TraceChrome MCP 作为真实浏览器真值来源，也**不替代** `test.py` 发起真实网络请求与业务放行验证。

---

## 一、选型决策矩阵：何时用 Node，何时选 `iv8`

在阶段 1–3 完成 TraceChrome 基线采集与 `get_api_footprint` / `get_object_detail` 盘点后，按以下特征选择本地运行底座（并记录在 `补环境进展清单.md` 的架构决策栏）：

| 维度 | 默认方案：Node（`code.js` + `rtproxy.js`） | 可选方案：`iv8` 社区版（`code_iv8.py`） | 可选方案：`iv8` Pro 版（若有授权） |
|---|---|---|---|
| **最适合目标** | 常规/中度请求签名、加密参数、遥测脚本、纯算法/轻 DOM 模块、需独立 `node code.js` 交付 | 重度 WebIDL 原型链/receiver 校验、大量 DOM/CSSOM/SVG/Event 交互、需流式 HTML 解析（`page.load`）与事件循环的脚本 | 在社区版基础上额外依赖 CSS 盒模型布局、多上下文 Worker 并行执行、完整协议栈的重度场景 |
| **宿主原生保真度** | 需手工维护大区、`fun_to_native`、原型链与 descriptor（按需编 `undetectable` 插件） | C++ 原生 `v8::FunctionTemplate`/`ObjectTemplate`，天然支持 `Illegal invocation`、`[native code]`、`isTrusted=true`、`document.currentScript` | 更高（含布局/动画/多上下文 Worker/spec 边界对齐） |
| **可观测性与可控性** | **极高**：全 JS 源码可控，`proxylog.jsonl` 逐次落盘 | **中高**：内置 `debug` API 监控、DevTools 远程调试，但 C++ 层闭源不可改 | 同社区版（C++ 层闭源） |
| **社区版已知缺口** | 需按需手补复杂 DOM/Canvas/Worker | **无 CSS 布局盒模型、无真多上下文 Worker 并行、部分图形/音频/媒体为接口级桩实现、无内置真实网络栈** | 仍有底层图形/音频硬件渲染差异与服务端黑盒风控限制 |
| **交付形式** | `code.js` + `assets/rtproxy.js` + `test.py` | `code_iv8.py`（或 `runtime/*.iv8.py`）+ `test.py` | 同左（需遵守商业授权要求） |

### 选型口诀
1. **默认先评估 Node**：若 `get_api_footprint` 显示宿主读取集中在常规 `navigator` / `location` / `document` / `storage` / `crypto` / 少量 DOM 节点，优先走 **Node + `rtproxy.js`**（完全透明、可控、易调试、无闭源风险）。
2. **明确命中重度 DOM/WebIDL 门槛时切 `iv8`**：当目标脚本存在密集 WebIDL 原型链与 receiver 检查、重度 HTML/DOM/CSSOM 树操作、流式 `<script>`/`DOMContentLoaded`/`load` 生命周期依赖，或用户明确要求使用 `iv8` 时，切换到 **`iv8` 路线**。
3. **先查环境再决策**：切换前先检测当前 Python 环境是否已安装 `iv8`：
   ```bash
   python3 -c "import iv8; print(getattr(iv8, '__version__', 'installed'))"
   ```
   若未安装且用户确认启用，可执行：
   ```bash
   pip install --upgrade iv8 -i https://pypi.org/simple
   ```
   （支持 Python 3.9–3.14，Windows / Linux x64·aarch64 / macOS arm64·x86_64；macOS 属较新支持，使用前需先跑最小冒烟确认无平台异常。）

---

## 二、TraceChrome MCP → `iv8` 证据映射闭环

切换至 `iv8` 路线时，严格遵守与 Node 路线完全一致的**双证原则与硬门禁**：

### 1. 从 TraceChrome MCP 提取真实基线
- `get_summary` / `get_api_footprint`：确认目标脚本实际访问了哪些接口、是否涉及多上下文 `Worker` / `iframe` / CSS 布局 / Canvas / WebGL / Audio；
- `get_object_detail` / `get_records(..., mode="raw")`：提取真实浏览器观测到的 `navigator`、`navigator.userAgentData`、`screen`、`location`、`webgl` 参数、Cookie/Storage 初值与关键返回值；
- `get_http_flows` / `get_request_detail` / `list_scripts` / `get_script_source`：获取目标页面 HTML、外链 JS、响应头（含 `Set-Cookie` / `CSP`）及最终提交请求基线。

### 2. 对齐 `iv8` `environment` 配置（严禁凭空编造）
- 先用 `iv8.JSContext.get_defaults()` 查看当前版本 `iv8` 支持的所有配置路径与默认值；
- 仅将 **TraceChrome 证据中确实存在且与当前目标链路相关** 的字段填入 `environment` 字典（例如 `navigator.userAgent`、`navigator.platform`、`navigator.languages`、`navigator.userAgentData`、`screen.*`、`location.href`、`webgl.vendor/renderer` 等），避免写入未支持路径导致噪声或破坏内部一致性。

### 3. 页面加载、脚本执行与调试定位
- **需要完整页面生命周期**（`<script>` 顺序、`document.currentScript`、`DOMContentLoaded`/`load`、内联与外联资源）：使用 `window.__iv8__.page.load({ baseURL, html, resources, headers })`；
- **单脚本/纯模块执行**：直接 `ctx.eval(...)`，必要时通过 `ctx.add_resource(url, body, status, headers)` 注入外联静态脚本；
- **时间与事件循环推进**：通过 `time_mode="logical"`（或 `"system"`）与 `__iv8__.eventLoop.*`（`advance` / `tick` / `drain`）驱动定时器与微任务；涉及交互事件时使用 `__iv8__.input.dispatchMouseEvent` / `dispatchPointerEvent`（`isTrusted=true`）；
- **缺口观察与对比**：利用 `iv8` 的 `debug` 模式（内置 API 调用链与反射监控，配合 `ignore_apis` 降噪）或 `with_devtools()` 定位缺失/异常访问点，再回到 TraceChrome MCP 日志验证真实浏览器返回值。
- **少量定向补丁**：若确实需要补充极少量 `iv8` 未覆盖的特定接口，使用 `__iv8__.wrapNative(fn, name)` 保持原生函数外观，并紧跟证据来源注释；**禁止**大面积重写 `iv8` 内置原型链。

### 4. 标准交付结构（`iv8` 路线）
```text
任务目录/
├── code_iv8.py          #（或多模块 runtime/*.iv8.py）封装 iv8.JSContext、environment 与稳定导出函数 get_xxx(input)
├── test.py              # 调用 code_iv8.get_xxx(input) 实时产出参数，发起真实 HTTP/WS 请求并验证目标业务放行
├── param_info.md        # 参数规格、所选引擎说明（iv8 版本与关键 environment 项）与验证口径（按需）
└── 补环境进展清单.md     # Checkpoint 状态文件（记录引擎选择、已证伪路线与当前状态）
```

> **反假完成硬约束同样适用**：
> - `add_resource` / `page.load.resources` **仅允许注入静态 JS/HTML/CSS 资源或当前会话实时拉取的前置接口响应**，严禁把 TraceChrome 抓到的历史动态 token、旧 challenge 响应或旧成功报文写死为离线假响应；
> - `code_iv8.py` 运行时严禁读取 `trace_root` 日志文件；
> - 最终验收仍以 **`code_iv8.py` 按显式输入实时产出目标值 + `test.py` 真实网络请求拿到业务放行** 为唯一完成口径。

---

## 三、能力边界、止损与切换规则

在 `iv8` 迭代过程中，如命中以下任一信号，须立即如实记录进 `补环境进展清单.md` 并重新评估引擎路线，严禁陷入无意义盲改：

1. **命中社区版明确能力边界**：
   - 目标链路强依赖 **CSS 盒模型布局/字体动态测量**、**真多上下文并行 `Worker` / `OffscreenCanvas` 协同**、或 **真实硬件图形/音频渲染管线输出一致性**，且社区版桩实现无法满足校验需求；
2. **闭源 C++ 底层规范分歧**：
   - 遇到 `iv8` 自身 C++ 绑定层与真实 Chromium 之间的边界行为差异（无法通过 `environment` 调整解决），且在 JS 层 monkey-patch 会破坏原生一致性；
3. **跨层非 JS 因素主导**：
   - 本地 `code_iv8.py` 已无异常跑通并实时出值，`test.py` 请求面与 TraceChrome `http_packet` 关键结构核对一致，但服务端仍返回黑盒拒签/降级——此时应优先按 `references/workflow-payload-evidence-gate.md` 与 `references/workflow-codejs-verify-escalate.md` 排查网络层/会话态/风控边界，不要无限堆叠无关补丁。
4. **许可证边界提醒**：
   - `iv8` 社区版仅限个人学习、研究与非商业用途，禁止反编译/反汇编或未经许可再分发；商业项目如需使用须获取官方 Pro 授权或改用 Node 方案。
