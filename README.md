# TraceChrome

<p>
  <strong><a href="#chinese">中文</a></strong> | <a href="#english">English</a>
</p>

<a id="chinese"></a>

TraceChrome 是面向浏览器行为追踪、Web 安全研究与高保真沙箱运行时分析的 macOS Apple Silicon 浏览器发行包（`Chromium.app`），配合纯 Node 实现的 MCP 服务包（`trace-mcp-ts`，内置 Streamable HTTP 服务与 stdio 双传输层）。

编译好的 macOS arm64 浏览器发行包（当前最新版本：**`v0.8.0`**，基于 Chromium `149.0.7796.0`）可直接从本仓库的 [GitHub Releases (`v0.8.0` Latest)](https://github.com/ricowu0125/TraceChrome/releases/tag/v0.8.0) 下载。

---

## 目录结构

| 路径 | 作用 |
|---|---|
| `trace-mcp-ts/` | MCP 核心与本地 HTTP/stdio 服务（`v0.8.0`，提供 **36 个工具**：多 Agent 并发隔离与默认有头模式、8 档 `trace_profile` 含 **`algo` 纯算档位**（自动关闭 V8 JIT 防逃逸）与 **`slice_algo_trace`** 按发包 Sink 倒推切片、Wasm 线性内存前后快照、流式 GB 级日志摘要/稀疏游标索引查询、固定预算 `browser_stop`、CDP 导航与 `preload_script`、`eval_js`、调用树/根调度/祖先回溯与按 `func_id` 查调用、离线宿主对象详情 `get_object_detail`、跨日志流式正则检索 `search_all`、按 Realm+Worker 聚合宿主 API 调用面与分页、脚本 `1→N` 溯源与字节切片、二进制 Blob 列举/验签/解码、`Canvas/WebGL/WebAudio` 序列分组、决策前后宿主探针、异常去重、跨会话 diff、postMessage 关联、带 `request_kind`/独立 POST 正文模式的网络/Wasm 跟踪读取） |
| `tracechrome-runtime-analysis/` | 配套的 Web 安全研究与浏览器运行时分析 Agent Skill（整合 TraceChrome MCP 36 工具取证闭环与 `algo`/`slice_algo_trace` 纯算工作流、双本地运行时引擎：默认 Node `assets/rtproxy.js` 与可选 Python `iv8` C++ V8 运行时指南、离线流式 `scripts/trace_query.py`、21 份标准 DOM/BOM 语义卡与证据门禁） |
| `README.md` | 中英双语说明文档：MCP 与配套 Skill 安装部署、全量配置参数参考与 36 个工具完整使用手册 |

---

## 一、安装与启动 MCP 服务

在 Apple Silicon Mac（macOS 12+，Node 18+）上，只需下载 Release 中的 `Chromium.app` 并构建 `trace-mcp-ts` 即可启动服务。

### 1. 下载并准备 `Chromium.app`（当前版本：`v0.8.0`）

从 [GitHub Releases (`v0.8.0` Latest)](https://github.com/ricowu0125/TraceChrome/releases/tag/v0.8.0) 下载 `TraceChromium-v0.8.0-149.0.7796.0-arm64-mac.zip` 并解压得到 `Chromium.app`（包内 `Chromium.app/Contents/TraceChrome-VERSION.txt` 可查看当前构建版本信息）。

> **注意**：
> - 发行版仅带链接器 ad-hoc 签名，未公证；首次运行前若被 macOS Gatekeeper 拦截，请执行：
>   ```bash
>   xattr -dr com.apple.quarantine /绝对路径/Chromium.app
>   # 或
>   xattr -cr /绝对路径/Chromium.app
>   ```

### 2. 安装与构建 `trace-mcp-ts`

```bash
cd trace-mcp-ts
npm install && npm run build && npm test
```

### 3. 启动 MCP 服务（Streamable HTTP 模式 / stdio 模式）

#### 方式 A：常驻 Streamable HTTP 服务（推荐，支持多 Agent 共享连接）

```bash
cd trace-mcp-ts
TRACE_MCP_PORT=60148 \
node dist/node-main.js \
  --data-dir "$HOME/Library/Application Support/trace-shell" \
  --chrome-bin "/绝对路径/Chromium.app/Contents/MacOS/Chromium"
```

- 启动后标准输出会打印 `@MCP_READY http://127.0.0.1:60148/mcp <discovery-path>`。
- 实际监听地址同时写入发现文件：`<data-dir>/mcp-port.json`（含 `url`、`port`、`pid`）。
- 健康检查：`curl http://127.0.0.1:60148/mcp` 返回 `{"ok":true,"server":"trace","version":"0.2.0","protocol":"2025-03-26","sessions":0}` 即表示服务就绪。

**`node dist/node-main.js` 命令行参数与环境变量完整列表**：

| 参数 / 环境变量 | 默认值 | 说明 |
|---|---|---|
| `TRACE_MCP_PORT`（环境变量） | 随机空闲端口（常用 `60148`） | 指定 HTTP MCP 服务监听端口（仅绑定 `127.0.0.1`） |
| `--data-dir <DIR>` | `./shell-data` | 持久化配置（`config.json`）、端口发现文件（`mcp-port.json`）及默认会话存储根目录 |
| `--chrome-bin <PATH>` | 自动探测 | 指定 `Chromium.app/Contents/MacOS/Chromium` 二进制绝对路径（会持久化写入 `<data-dir>/config.json`） |
| `--trace-dir <DIR>` | `~/Downloads/TraceChromeLog` | 覆盖会话跟踪日志输出根目录（每个会话位于 `<trace-dir>/sessions/<timestamp>-<session_id>/`） |
| `--profile <GEAR>` | `full` | 设置 UI/自动启动时的默认跟踪档位 |
| `--auto-start [URL]` | 不自动启动 | 启动 HTTP 服务后立即自动拉起一个浏览器跟踪会话 |
| `--quit-after <MS>` | 不自动退出 | 运行指定毫秒数后优雅关闭所有会话并退出（用于自动化脚本） |

#### 方式 B：标准输入输出（stdio）模式

若客户端希望以子进程 stdio 方式直接拉起 MCP：

```bash
TRACE_CHROME_BIN="/绝对路径/Chromium.app/Contents/MacOS/Chromium" \
TRACE_MCP_ROOT="$HOME/Downloads/TraceChromeLog" \
node /绝对路径/trace-mcp-ts/dist/server-main.js
```

### 4. 注册到 Agent（Claude Code / Grok CLI / Cursor / Antigravity）

确认 `GET http://127.0.0.1:60148/mcp` 返回 `ok: true` 后，将服务注册到客户端：

```bash
# Claude Code
claude mcp add --transport http trace http://127.0.0.1:60148/mcp

# Grok CLI
grok mcp add --transport http --scope user trace http://127.0.0.1:60148/mcp
```

### 5. 安装配套运行时分析 Skill（`tracechrome-runtime-analysis`）

本仓库内置了面向 Web 安全研究、与 TraceChrome MCP 深度整合的浏览器运行时分析 Skill（位于 `tracechrome-runtime-analysis/`），包含：
- **TraceChrome MCP 21 工具取证工作流**：`browser_start(profile="full")` -> `get_http_flows` / `get_request_detail` -> `get_call_tree` / `get_call_detail` -> `get_records(..., mode="raw")`，把内核追踪真值直接接入宿主兼容分析闭环；
- **本地双引擎宿主观测闭环**：默认支持 Node 修复版 `assets/rtproxy.js`（支持 `proxylog.jsonl` 结构化落盘、Symbol 安全序列化、WeakMap 版 `fun_to_native` 防 `Object.getOwnPropertySymbols` 泄露）与 `assets/native_to_string.js` / `assets/node-v8-undetectable-addon/`；同时支持可选 **Python `iv8`** C++ V8 + BOM/DOM/CSSOM 运行时接入指南（`references/iv8-runtime-guide.md`，含 Node vs `iv8` 选型矩阵与能力边界约束），并配套 `scripts/trace_query.py`；
- **标准规范卡与质量门禁**：21 份标准 Web API / DOM / BOM 语义卡（`references/env-objects/`）、1 份去历史值偏置的 6 类客户端运行时架构速查表（`references/runtime-architecture-patterns.md`，专为强基础模型 + 高精度 Trace 设计，避免单站旧经验误导），以及严格证据链、禁止 VMP 内部插装等工程规范。

根据你使用的 Agent 客户端，将 `tracechrome-runtime-analysis/` 复制或软链接到对应 Skills 目录即可自动发现：

```bash
# 1. Antigravity（全局生效）
mkdir -p ~/.gemini/config/skills
cp -R ./tracechrome-runtime-analysis ~/.gemini/config/skills/tracechrome-runtime-analysis

# 2. Grok CLI（全局生效）
mkdir -p ~/.grok/skills
cp -R ./tracechrome-runtime-analysis ~/.grok/skills/tracechrome-runtime-analysis

# 3. Claude Code（全局生效）
mkdir -p ~/.claude/skills
cp -R ./tracechrome-runtime-analysis ~/.claude/skills/tracechrome-runtime-analysis

# 4. Codex CLI（全局生效）
mkdir -p ~/.codex/skills
cp -R ./tracechrome-runtime-analysis ~/.codex/skills/tracechrome-runtime-analysis

# 5. 仅在当前项目生效（Workspace 级）
mkdir -p ./.agents/skills
cp -R ./tracechrome-runtime-analysis ./.agents/skills/tracechrome-runtime-analysis
```

> **使用方式**：安装完成后重启或新开会话，在对话中直接要求 Agent 使用 `tracechrome-runtime-analysis` Skill 配合 TraceChrome MCP 分析目标页面（例如：“用 `tracechrome-runtime-analysis` 配合 TraceChrome MCP 分析 `<目标 URL>` 的客户端脚本执行链与宿主 API 依赖，并构建可独立验证的 Node `code.js` 和 `test.py`”）。
> **注意**：TraceChrome MCP 的详细参数说明与 `extra_env` 调优已在 Skill 内的 `references/tracechrome-mcp-tools.md` 中同步对齐，无需手工配置外部代理。

---

## 二、全量配置说明（`trace_profile` 七档预设与 `extra_env` 环境变量大全）

在调用 `browser_start`（或 `set_trace_config`）时，通过 `trace_profile` 选择预设档位，并通过 `extra_env` 传入细粒度 `MOZ_DOM_*` 环境变量覆盖。

> **重要机制**：
> 1. **启动期缓存语义**：内核所有 `MOZ_DOM_*` 环境变量在 Chromium 进程启动时读取一次并缓存到原子变量中（确保关闭态零开销），**运行中无法热切换档位**；修改档位或 `extra_env` 需 `browser_stop` 后重新 `browser_start`。
> 2. **运行期动态闸门（Gate）**：唯一可在运行期动态开关的是 `set_trace_config(gate="open"|"close")`（前提是启动时在 `extra_env` 中配置了 `MOZ_DOM_TRACE_GATE` 路径）。
> 3. **默认同步直写**：MCP 启动浏览器时默认自动注入 `MOZ_DOM_TRACE_ASYNC="0"`（同步落盘，保证进程被杀或崩溃时零丢尾）；如需极长会话异步缓冲写入，可在 `extra_env` 中显式传 `{"MOZ_DOM_TRACE_ASYNC": "1"}`。

### 1. 七档 `trace_profile` 预设对照表

| 档位名称 | 适用场景 | 自动开启的内核通道与环境变量 |
|---|---|---|
| `minimal` | 仅观察 DOM 属性读写基线 | `MOZ_DOM_TRACE=1`（仅写 `run.jsonl` 的 `get`/`set`/`call`/`construct`） |
| `dom` | DOM + 事件 + 存储 + Cookie | `minimal` + `MOZ_DOM_EVENT_TRACE_FULL=1` + `MOZ_DOM_STORAGE_TRACE=1` + `MOZ_DOM_STORAGE_IDB_TRACE=1` + `MOZ_DOM_COOKIE_TRACE=1` |
| `jscall` | 常规脚本行为分析与调用树因果追踪 | `dom` + `MOZ_DOM_JSCALL_TRACE=1` + `MOZ_DOM_JSCALL_SOURCE=1`（产出 `jscall/*.jsonl`、`*.bin`、`*.dict.jsonl` 及 `script_*.js`/`eval_*.js` 源码落盘） |
| `jscall-opcode` | V8 字节码单步级深度追踪 | `jscall` + `MOZ_DOM_JSCALL_OPCODE_TRACE=1`（逐条字节码派发落盘，体积巨大，建议配合 `extra_env.MOZ_DOM_JSCALL_OPCODE_URL` 限定目标脚本 URL） |
| `wasm` | WebAssembly 模块与跨界调用分析 | `jscall` + `MOZ_DOM_WASM_DUMP=1` + `MOZ_DOM_WASM_INSN=1` + `MOZ_DOM_WASM_CALL=1`（落盘 `.wasm` 二进制、编译元信息、指令与 JS↔Wasm 互调） |
| `network` | 网络请求与 JS 调用点关联抓包 | `jscall` + `MOZ_DOM_HTTP_PACKET_TRACE=1` + `MOZ_DOM_HTTP_PACKET_BODY_MAX_BYTES=16777216` + `MOZ_DOM_WS_TRACE=1`（内核 URLLoader 直写，带 `origin_call_id` 与 gzip/br/deflate 自动解压） |
| `full`（**默认**） | 复杂安全机制/遥测/沙箱全量采集（推荐档） | 开启除逐字节码外的**全部通道**：`dom` + `jscall` + `wasm` + `network` + `MOZ_DOM_ENTROPY_TRACE=1`（时间/随机数/UUID 熵源）+ `MOZ_DOM_JSCALL_CAUGHT_EXCEPTION=1`（含被 `try/catch` 吞掉的异常）+ `MOZ_DOM_JSCALL_NATIVE=1` + `MOZ_DOM_TRACE_OPERATORS=1` + `MOZ_DOM_TRACE_INTERNAL=1` + `MOZ_DOM_TRACE_MAX_VALUE_BYTES=16384` + `MOZ_DOM_TRACE_UNFILTER`（豁免全部高频 API 黑名单） |

---

### 2. `extra_env` 白名单环境变量完整参考手册

`trace_profile`（当传入对象时）与 `extra_env` 会做严格的白名单校验，任何非 `MOZ_DOM_*` 或拼写错误的变量名都会立即抛错拒绝，防止静默失效。

#### (1) JSCall 调用树、热循环聚合、源码落盘与字节码控制

| 环境变量名 | 默认值 | 取值类型/范围 | 详细说明与使用方式 |
|---|---|---|---|
| `MOZ_DOM_JSCALL_TRACE` | `"0"`（`jscall` 及以上为 `"1"`） | `"1"` / `"0"` | 开启 V8 函数调用跟踪（生成 `jscall/trace_jscall_process_<pid>.{jsonl,bin,dict.jsonl}`） |
| `MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT` | `"320"` | 非负整数 | **单函数热循环折叠阈值（核心调优项）**：<br>• 同一 `(func_id, kind)` 的非顶层函数前 `N` 次调用保留完整 `.bin` 槽与 `type: "call"` 明细；第 `N+1` 次起转入热循环聚合，冲刷为 `type: "call_aggregate"`（含 `calls`/`total_duration_us`/`p50_us`/`p99_us`/`first_seq`/`last_seq`/`dropped_detail`）。<br>• **零副作用丢失保证**：顶层根调用永不折叠；被折叠帧内部触发的任何 DOM / 网络 / 异常 / 新子函数调用自动穿透继承最近已记录祖先的 `call_id`。<br>• 设为 `"5000"`：保留每个函数前 5,000 次完整明细；<br>• 设为 `"0"`：**彻底关闭热循环折叠**，记录每一次函数调用。 |
| `MOZ_DOM_JSCALL_MAX_RECORDS` | `"2000000"` | 非负整数 | 单进程 `jscall` 明细记录数硬熔断上限（默认 200 万条；超限写入一条 `{"type":"jscall_overflow","reason":"max_records"}` 后停止写明细；设为 `"0"` 关闭上限） |
| `MOZ_DOM_JSCALL_MAX_FILE_BYTES` | `"536870912"` | 字节数 | 单进程 `jscall` `.jsonl` 文件体积硬熔断上限（默认 512 MB；超限写入 `{"type":"jscall_overflow","reason":"max_file_bytes"}`） |
| `MOZ_DOM_JSCALL_SOURCE` | `"0"`（`jscall` 及以上为 `"1"`） | `"1"` 或 URL 子串 CSV | 落盘首次执行的 JS 脚本源码（`script_<sha256>_<len>.js`）与动态 `eval`/`Function` 源码（`eval_<sha256>_<len>.js`）。设为 `"1"` 采集全部内容脚本；也可传 `"app.js,turnstile"` 仅落盘 URL 匹配子串的脚本 |
| `MOZ_DOM_JSCALL_CAUGHT_EXCEPTION` | `"1"`（随 `JSCALL_TRACE` 默认开） | `"1"` / `"0"` | 在 V8 `Isolate::Throw` 处记录所有抛出的异常 `type: "exception_throw"`（含 `"caught": true/false`、`"error_name"`、`"message"` 及结构化 `"stack"` 数组），可捕获被混淆代码 `try/catch` 静默吞掉的探测异常 |
| `MOZ_DOM_JSCALL_NATIVE` | `"0"`（`full` 为 `"1"`） | `"1"` / `"0"` | 开启后在 `jscall/*.jsonl` 中额外写入 WebIDL 方法/构造调用的 `type: "native_call"` 行（带 `"ref_seq"`、`"args"`、`"return_value"`） |
| `MOZ_DOM_JSCALL_LIMIT` | `"0"`（不限） | 非负整数 | 单进程 `call_id` 分配总上限（0 为不限制） |
| `MOZ_DOM_JSCALL_OPCODE_TRACE` | `"0"`（`jscall-opcode` 为 `"1"`） | `"1"` / `"0"` | 开启 V8 解释器逐字节码派发追踪 |
| `MOZ_DOM_JSCALL_OPCODE_URL` | `""` | URL 子串 CSV 或 `"*"` | 限定开启逐字节码追踪的脚本 URL 子串（如 `"challenge.js"`；`"*""` 为匹配全部脚本，仅建议在短会话单点调试时使用） |
| `MOZ_DOM_JSCALL_OPCODE_LIMIT` | `"0"` | 非负整数 | 字节码记录条数上限 |

#### (2) 核心 DOM 追踪（`run.jsonl`）与值序列化控制

| 环境变量名 | 默认值 | 取值类型/范围 | 详细说明与使用方式 |
|---|---|---|---|
| `MOZ_DOM_TRACE` | `"1"` | `"1"` / `"0"` | 核心 WebIDL 属性 `get`/`set`、方法 `call`、构造器 `construct`/`get_constructor`、Promise `promise_settle`、迭代器 `iterate` 及命名/索引拦截器追踪开关 |
| `MOZ_DOM_TRACE_MAX_VALUE_BYTES` | `"16384"` | `256..16777216` | `run.jsonl` 中单个字符串、参数或对象的最大序列化 UTF-8 字节数（默认 16 KB）。超过该长度时自动在**合法的 UTF-8 码点边界**安全回退截断，在闭合引号内追加 `...`，并附加 `"value_truncated": true, "value_total_bytes": N` |
| `MOZ_DOM_TRACE_UNFILTER` | `""`（`full` 全豁免） | 成员名 CSV | 默认高频黑名单包含 `requestAnimationFrame,cancelAnimationFrame,clearTimeout,clearInterval,getComputedStyle,scrollTo,scrollBy,getBoundingClientRect`；在此传入成员名 CSV 即可豁免录制（`full` 档已默认全部豁免） |
| `MOZ_DOM_TRACE_ASYNC` | `"0"`（MCP 自动注入） | `"0"` / `"1"` | `"0"` 为同步直写落盘（防崩溃丢尾）；`"1"` 为后台线程队列异步批量落盘 |
| `MOZ_DOM_TRACE_LIMIT` | `"0"`（不限） | 非负整数 | `run.jsonl` 单进程最大记录条数（0 为不限） |
| `MOZ_DOM_TRACE_GATE` | `""` | 文件绝对路径 | 启用运行期文件闸门（配合 `set_trace_config(gate="open"|"close")` 控制暂停与恢复录制） |
| `MOZ_DOM_TRACE_GATE_POLL_MS` | `"100"` | 毫秒整数 | Gate 文件状态轮询间隔（毫秒） |
| `MOZ_DOM_TRACE_SELFTEST` | `"0"` | `"1"` / `"0"` | 设为 `"1"` 时实时输出 `<trace_root>/instrumented_interfaces.json`（包含当前进程已插桩的全部 WebIDL 接口与成员列表） |
| `MOZ_DOM_TRACE_OPERATORS` / `MOZ_DOM_TRACE_INTERNAL` | `"0"`（`full` 为 `"1"`） | `"1"` / `"0"` | 开启 Reflect / Object / Intl 等内置元编程与内部钩子录制 |

#### (3) 网络抓包（`http_packet/` & `websocket_*.jsonl`）

| 环境变量名 | 默认值 | 取值类型/范围 | 详细说明与使用方式 |
|---|---|---|---|
| `MOZ_DOM_HTTP_PACKET_TRACE` | `"0"`（`network`/`full` 为 `"1"`） | `"1"` / `"0"` | 开启 Chromium 网络服务层 `URLLoader` 原始报文落盘（生成 `http_packet/index.jsonl`、`requests/`、`bodies/`，天然携带渲染进程 `origin_pid` 与 `origin_call_id`，零 CDP 探测特征） |
| `MOZ_DOM_HTTP_PACKET_BODY_MAX_BYTES` | `"16777216"`（16 MB） | `256..16777216` | 单条 HTTP 请求/响应体最大落盘字节数（默认 16 MB，支持 gzip / brotli / deflate 压缩体完整落盘并在 MCP 侧自动解压为 `decompressedText`） |
| `MOZ_DOM_HTTP_PACKET_CAPTURE_URL` | `""`（全采） | URL 子串 CSV | 按 URL 子串过滤需落盘的 HTTP 报文（空字符串表示捕获全部 URL） |
| `MOZ_DOM_WS_TRACE` | `"0"`（`network`/`full` 为 `"1"`） | `"1"` / `"0"` | 开启 WebSocket 握手（`websocket_handshake.jsonl`）与收发帧（`websocket_frames.jsonl`）落盘，并在渲染进程 `jscall` 中记录 `type: "ws_bind"` 关联调用点 |
| `MOZ_DOM_WS_MAX_BYTES` | `"65536"` | 字节数 | 单条 WebSocket 帧 payload 最大落盘字节数 |

#### (4) 事件、存储、Cookie、Wasm 与熵源（Entropy）

| 环境变量名 | 默认值 | 详细说明 |
|---|---|---|
| `MOZ_DOM_EVENT_TRACE_FULL` / `MOZ_DOM_EVENT_TRACE` | `dom` 及以上为 `"1"` | 开启 DOM 事件派发（`event_dispatch`）、监听器注册（`eventListenerAdds`）与回调触发（`eventListenerCalls`）追踪，落盘于 `event/trace_event_process_<pid>.jsonl` |
| `MOZ_DOM_STORAGE_TRACE` / `MOZ_DOM_STORAGE_IDB_TRACE` | `dom` 及以上为 `"1"` | 开启 `localStorage` / `sessionStorage`（`getItem`/`setItem`/`removeItem`/`clear`/`key`，带 `origin_call_id` 与新旧值对比）及 `IndexedDB` 两阶段事务追踪，落盘于 `storage/trace_storage_process_<pid>.jsonl` |
| `MOZ_DOM_COOKIE_TRACE` | `dom` 及以上为 `"1"` | 开启 `document.cookie` 与 HTTP `Set-Cookie` 读写决策追踪，落盘于 `cookie/trace_cookie_process_<pid>.jsonl` |
| `MOZ_DOM_WASM_DUMP` / `MOZ_DOM_WASM_INSN` / `MOZ_DOM_WASM_CALL` | `wasm`/`full` 为 `"1"` | 开启 `.wasm` 模块落盘（`wasm/wasm_<sha256>_<len>.wasm`）、指令追踪与 `js_to_wasm` / `wasm_to_js` 跨界调用记录（`wasm/trace_wasm_process_<pid>.jsonl`） |
| `MOZ_DOM_WASM_DUMP_MAX` / `MOZ_DOM_WASM_DUMP_TOTAL` | `8MiB` / `128MiB` | 单个 `.wasm` 模块最大落盘字节数与单进程累计 `.wasm` 落盘配额 |
| `MOZ_DOM_ENTROPY_TRACE` | `full` 为 `"1"` | 开启时间与随机熵源录制（`Date.now`、`performance.now`、`Math.random`、`crypto.getRandomValues` 全量字节 SHA256 与 hex、`crypto.randomUUID`），落盘于 `entropy/trace_entropy_process_<pid>.jsonl`，用于确定性重放沙箱构建 |

---

## 三、21 个 MCP 工具完整使用手册

多数工具的 `session_id` 参数可省略：HTTP 模式下每个 Agent 客户端（`Mcp-Session-Id`）在调用 `browser_start` 后会自动绑定自己的默认浏览器会话，互不串台；若存在多个并发运行会话且当前客户端未绑定，省略 `session_id` 会显式报错拒绝，防止误操作他人浏览器。

### 1. 浏览器与会话生命周期控制（9 个工具）

#### ① `browser_start` —— 启动浏览器并注入 Trace 环境
- **参数**：
  - `url`（`string`，可选）：启动后初始打开的 URL（不传时默认打开 `about:blank`）。
  - `trace_profile`（`string | object`，**默认 `"full"`**）：预设档位名（`minimal` / `dom` / `jscall` / `jscall-opcode` / `wasm` / `network` / `full`）或显式 `MOZ_DOM_*` 键值对象。
  - `headless`（`boolean`，**默认 `false`**）：
    - `false`（**默认有头真机模式**）：弹出真实窗口，启用 Apple Metal 硬件 GPU，不传 `--headless`，**`navigator.webdriver === false`**；
    - `true`（仅特殊无头/CI 场景显式开启）：后台静默运行，自动附加 `--headless --disable-gpu`。
  - `extra_env`（`object`，可选）：附加或覆盖白名单内的 `MOZ_DOM_*` 环境变量。
  - `extra_args`（`string[]`，可选）：附加 Chromium 启动命令行参数（注：`--no-sandbox` 与 `--no-first-run` 恒自动注入）。
  - `timeout_s`（`integer`，默认 `60`）：等待 DevTools 端口就绪超时秒数。
- **调用示例**：
  ```json
  {
    "url": "https://app.vmiss.com/",
    "trace_profile": "full",
    "headless": false,
    "extra_env": {
      "MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT": "1000"
    }
  }
  ```
- **返回**：`{ session_id, trace_root, chrome_pid, devtools_ws, profile, env_applied, chrome_log }`。

#### ② `browser_navigate` —— 纯净 CDP 页面导航
- **参数**：
  - `url`（`string`，**必填**）：目标 URL。
  - `wait_until`（`"load" | "idle" | "none"`，默认 `"load"`）：等待页面加载完成条件。
  - `timeout_ms`（`integer`，默认 `30000`）：超时毫秒数。
  - `session_id`（`string`，可选）。
- **特点**：底层仅发 `Page.navigate`，**不调用 `Runtime.enable`**，零 CDP 注入痕迹。

#### ③ `eval_js` —— 页面上下文单次 JS 求值
- **参数**：
  - `expression`（`string`，**必填**）：要执行的 JS 表达式。
  - `await_promise`（`boolean`，默认 `false`）：若表达式返回 Promise（如 `fetch`），设为 `true` 等待其 resolve。
  - `return_by_value`（`boolean`，默认 `true`）：按 JSON 值返回结果。
  - `timeout_ms`（`integer`，默认 `10000`）。
  - `session_id`（`string`，可选）。

#### ④ `wait_for` —— 条件轮询等待（避免盲目 sleep）
- **参数**：
  - `condition`（`object`）：
    - `new_records_of_type`（`string`）：等待新增某类型记录（如 `"call"`、`"cookieWrites"`）；
    - `call_count_ge`（`integer`）：等待新增 JS 调用数 $\ge N$；
    - `min_flow_count`（`integer`）：等待 HTTP 网络流数量 $\ge N$；
    - `trace_idle_ms`（`integer`）：等待所有日志文件静默无新增达 $N$ 毫秒；
    - `chrome_exit`（`boolean`）：等待浏览器进程退出。
  - `timeout_ms`（`integer`，默认 `15000`）。
  - `session_id`（`string`，可选）。
- **调用示例**：
  ```json
  {
    "condition": { "min_flow_count": 10, "trace_idle_ms": 2000 },
    "timeout_ms": 15000
  }
  ```

#### ⑤ `set_trace_config` —— 运行期动态闸门（Gate）与下轮档位预设
- **参数**：
  - `gate`（`"open" | "close" | null`）：在运行中动态开启（写 gate 文件）或暂停（删 gate 文件）日志落盘。
  - `profile`（`string | object`）：预设下一次 `browser_start` 的档位。
  - `session_id`（`string`，可选）。

#### ⑥ `browser_status` —— 实时进程存活与资源监控
- **参数**：`session_id`（`string`，可选）。
- **返回**：`alive`、`pid`、`current_url`、`uptime_s`、进程组累计 CPU 时间 `cpu_s` 与常驻内存 `mem_bytes`、`gate_open`。

#### ⑦ `browser_stop` —— 优雅停止浏览器并汇总文件清单
- **参数**：`session_id`（`string`，可选）、`grace_ms`（`integer`，默认 `3000`）。
- **行为**：发送 `SIGTERM`（触发内核 `atexit` 冲刷所有未落盘的 JSCT 槽与 `call_aggregate` 桶），等待日志文件大小稳定后返回全量文件统计与 `source_files` 源码汇总。

#### ⑧ `list_sessions` —— 列出所有历史与活跃会话
- **参数**：无。返回所有会话的 `session_id`、`state`（`running`/`stopped`/`crashed`）、`profile`、`trace_root`、`url_history`。

#### ⑨ `get_session_status` & ⑩ `cleanup_session` —— 会话磁盘状态与清理
- **`get_session_status`**：返回指定会话各模块 `.jsonl`/`.bin` 文件的行数、字节数、最后写入时间、源码文件汇总 `source_files` 及总磁盘占用 `disk_bytes`。
- **`cleanup_session`**：参数 `session_id`（**必填**），彻底删除已停止会话的磁盘目录释放空间。

---

### 2. 调用树、源码与多通道日志检索（6 个工具）

#### ⑪ `get_summary` —— 全局日志概览（**分析任何会话的第一步**）
- **参数**：
  - `log`（`"all" | "domtrace" | "jscall" | "cookie" | "storage" | "event" | "wasm" | "entropy"`，默认 `"all"`）。
  - `session_id`（`string`，可选）。
- **返回**：每个通道的总行数 `lines`、字节数 `bytes`、`invalid_lines`、事件类型直方图 `type_histogram`、涉及的进程列表 `pid_set`、时间戳范围 `ts_range`、最慢调用排行 `call_stats.slowest` 以及各渲染进程 `.bin` 二进制槽的配对闭合统计 `jsct: { slots, paired, open_enters, orphan_leaves }`。

#### ⑫ `get_call_tree` —— 因果调用树渲染与副作用挂载（核心工具）
- **参数**：
  - `pid`（`integer`，可选）：指定渲染进程 PID（从 `get_summary` 的 `jscall.pid_set` 获取）；省略时自动均衡渲染所有进程的顶层调用树。
  - `format`（`"text" | "json"`，默认 `"text"`）：`"text"` 输出紧凑缩进树；`"json"` 输出结构化节点树、进程统计 `stats`（含 `aggregated_buckets` / `aggregated_calls` / `aggregated_dropped_detail`）、`ambient` 与 `unresolved_effects`。
  - `max_depth`（`integer`，默认 `6`，最大 `64`）：展开深度上限。
  - `max_nodes`（`integer`，默认 `200`，最大 `2000`）：单次返回节点预算。
  - `min_duration_us`（`integer`，默认 `0`）：过滤掉耗时低于该微秒数的细碎分支（根节点与异常节点自动豁免）。
  - `focus`（`string`，可选）：按函数名、脚本 URL（含 `eval_*.js`）或调用类型子串过滤，仅保留命中节点及其祖先路径。
  - `root_call_id`（`integer`，可选）：以指定 `call_id` 为根展开局部子树（不受限于顶层根）。
  - `include`（`object`，可选）：`{ dom: true, http: true, exceptions: true }` 控制是否在树节点旁渲染挂载的 DOM 副作用计数（`ev:N`）与 HTTP 请求流标记（`⮑ GET https://... →200`）。

#### ⑬ `get_call_detail` —— 单个调用节点的全量钻取（含源码上下文）
- **参数**：
  - `pid`（`integer`，**必填**）：渲染进程 PID。
  - `call_id`（`integer`，**必填**）：调用树中的 `[call_id]`（即 `seq`）。
  - `source_context_lines`（`integer`，默认 `5`，最大 `50`）：自动定位落盘的 `script_<sha256>_<len>.js` 或 `eval_<sha256>_<len>.js` 并截取函数定义行前后的源码上下文（自动裁剪百万级空白缩进与超长单行）。
- **返回**：该调用的父节点、直接子调用列表（前 50 项）、挂载在该调用下的全部 DOM/Cookie/Storage/Event 记录明细 `effects.records`、触发的网络请求 `flows`、二进制槽位信息 `slots`（含 `opcode` 与 `pc` 字节码偏移）以及源码片段 `source_context`。

#### ⑭ `get_func_dict` —— 查询函数字典表（`*.dict.jsonl`）
- **参数**：`pid`（`integer`，可选）、`url_contains`（`string`，可选）、`kind`（`"js" | "native"`，可选）、`cursor`（`string`，可选）。
- **返回**：函数级 `func_id` 到 `{ name, url, line, column, key }` 的精确映射（同一脚本内的每个函数拥有独立的 `func_id`、真实函数名、1-based 行号、0-based 列号及 64 位 `key = (script_id << 32) | func_offset`）。

#### ⑮ `get_script_source` —— 读取落盘的 JS 脚本或动态 `eval` 源码
- **参数**：
  - `sha256`（`string`，可选）：脚本 SHA256 子串；
  - `func_id`（`integer`，可选）：直接传 `func_id` 自动查找对应源码文件；
  - `url_contains`（`string`，可选）：按脚本文件名或内容子串匹配；
  - `line_range`（`[start_line, end_line]`，1-based 闭区间，可选）：按行分页读取；
  - `max_bytes`（`integer`，默认 `65536`）：单次最大返回字节数；
  - `trim_leading_whitespace`（`boolean`，默认 `false`）：设为 `true` 自动剥离混淆脚本头部的百万空格填充并返回 `leading_whitespace_trimmed_bytes`。

#### ⑯ `get_records` —— 多通道原始 `.jsonl` 流式过滤与游标分页
- **参数**：
  - `log`（`"domtrace" | "jscall" | "cookie" | "storage" | "event" | "wasm" | "entropy"`，默认 `"domtrace"`）。
  - `filters`（`object`，可选）：
    - `type`（`string[]`）：如 `["call", "construct"]`、`["exception_throw"]`、`["eval_call"]`、`["reflect"]`、`["call_aggregate"]`；
    - `interface`（`string`）：如 `"CSSStyleDeclaration"`、`"WebGLRenderingContext"`、`"Storage"`、`"Window"`；
    - `member`（`string`）：如 `"atob"`、`"set display"`、`"getParameter"`；
    - `origin_call_id`（`integer`）：精确查找某次 JS 函数调用触发的所有副作用记录；
    - `pid`（`integer`）：按进程 PID 过滤；
    - `url_contains`（`string`）：按 URL 或调用栈文件名子串过滤；
    - `since_seq`（`integer`）：仅返回 `seq >= since_seq` 的记录；
    - `text`（`string`）：全文子串搜索。
  - `mode`（`"compact" | "raw"`，默认 `"compact"`）：`"compact"` 模式将调用栈折叠为栈顶第 1 帧并将超长值预览截断为 80 字符；**需要查看完整展开对象/完整参数/完整调用栈时请传 `"mode": "raw"`**。
  - `limit`（`integer`，默认 `50`，最大 `500`）。
  - `cursor`（`string`，可选）：传入上一页返回的 `next_cursor` 继续向后翻页。

---

### 3. 网络报文、WebSocket 与 WebAssembly 专用工具（5 个工具）

#### ⑰ `get_http_flows` —— 查询 HTTP/HTTPS 请求流列表
- **参数**：
  - `filters`（`object`，可选）：`{ url_contains, method, status: [200, 403], from_cache, from_service_worker, origin_call_id }`。
  - `mode`（`"compact" | "full"`，默认 `"compact"`）：`"full"` 模式附带完整请求/响应头与重定向链。
  - `backend`（`"urlloader" | "cdp"`，可选）：`network`/`full` 档默认走内核 `"urlloader"` 直读（带 `origin_pid` 与 `origin_call_id`）。
  - `limit`（`integer`，默认 `50`）、`cursor`（`string`，可选）。

#### ⑱ `get_request_detail` —— 查看单条 HTTP 请求/响应头与自动解压正文
- **参数**：
  - `request_key`（`string`，**必填**，取自 `get_http_flows` 返回的 `request_key`）。
  - `include_body`（`boolean`，默认 `true`）。
  - `body_max_bytes`（`integer`，默认 `16384`，最大 `65536`）。
- **返回**：完整的请求头、响应头、POST 请求体、响应体原始字节/base64、完整 SHA256，以及对 `gzip` / `br` / `deflate` 压缩响应自动解压后的明文 `decompressedText`。

#### ⑲ `get_websocket_handshakes` & ⑳ `get_websocket_frames` —— WebSocket 握手与帧分析
- **`get_websocket_handshakes`**：参数 `url_contains`（可选），返回 WebSocket 建连握手 URL、状态码与请求/响应头。
- **`get_websocket_frames`**：参数 `url_contains`、`direction`（`"send" | "recv"`）、`opcode`（`integer`）、`limit`、`cursor`，返回每帧的方向、opcode、FIN 标志、长度与 base64 载荷 `payload_b64`。

#### ㉑ `get_wasm` —— WebAssembly 模块与跨界调用分析
- **参数**：
  - `what`（`"modules" | "meta" | "insns" | "calls"`，默认 `"modules"`）：
    - `"modules"`：列出落盘的 `wasm_<sha256>_<len>.wasm` 文件路径、字节大小与 SHA256；
    - `"meta"`：Wasm 模块编译/实例化元信息（导入/导出表）；
    - `"calls"`：`js_to_wasm` 与 `wasm_to_js` 跨界调用明细（含参数、返回值、`origin_call_id`、`tid`、`context_id`）；
    - `"insns"`：Wasm 指令级追踪记录。
  - `sha256`（`string`，可选）：按模块 SHA256 过滤。
  - `limit`（`integer`，默认 `50`）、`cursor`（`string`，可选）。

---

## 四、Agent 运行时分析最佳实践工作流

1. **高保真全量采集起手式**：
   - 使用 `browser_start(url="...", trace_profile="full", headless=false)` 启动有头全量会话（同时具备真实 Metal GPU、`navigator.webdriver === false`、16MB 网络抓包自动解压、熵源录制、异常捕获与函数级调用树）。
   - 用 `wait_for(condition={"min_flow_count": 5, "trace_idle_ms": 2000})` 等待核心脚本与网络请求落盘，然后调用 `browser_stop` 收口日志。
2. **自顶向下定位加密/签名入口**：
   - 先调 `get_summary()` 查看各进程 `pid_set` 与事件分布；
   - 调 `get_http_flows(filters={"url_contains": "/api/"})` 找到目标加密请求，记下其 `origin_pid`、`origin_call_id` 与 `request_key`；
   - 调 `get_request_detail(request_key="...")` 查看请求载荷与自动解压后的响应明文；
   - 调 `get_call_detail(pid=origin_pid, call_id=origin_call_id)` 或 `get_call_tree(pid=origin_pid, root_call_id=origin_call_id)`，一键定位发起该请求的精确 JS 函数、行号、源码上下文及同调用链下的全部 DOM/Storage/Entropy 访问。
3. **排查混淆 VM 中的环境探测与暗桩**：
   - 查被吞掉的探测异常：`get_records(log="jscall", filters={"type": ["exception_throw"]}, mode="raw")`；
   - 查动态生成的 `eval` 代码与返回值：`get_records(log="jscall", filters={"type": ["eval_call"]}, mode="raw")`；
   - 查 CSS / WebGL / Canvas / WebRTC 指纹读取：`get_records(log="domtrace", filters={"interface": "CSSStyleDeclaration"}, mode="raw")`；
   - 查热循环统计：`get_records(log="jscall", filters={"type": ["call_aggregate"]}, mode="raw")`。若需要对某个高频 VM 分发函数保留更多单步调用节点，可在下次 `browser_start` 时通过 `extra_env: {"MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT": "5000"}`（或 `"0"` 关闭折叠）重新采集。

---

## 五、版本更新记录（Changelog）

### `v0.8.0`（2026-12-04，纯算级算法执行追踪内核升级：`algo` 档位 + 带操作数值运算符 / S-Box / 编解码锚点 / Wasm 线性内存快照 + 工具 #36 `slice_algo_trace`）
- **发行包**：`TraceChromium-v0.8.0-149.0.7796.0-arm64-mac.zip`
- **Chromium 内核纯算追踪能力（5 大增强）**：
  1. **V8 Ignition 带操作数真值运算符 Trace + 防 JIT 逃逸**：`MOZ_DOM_ALGO_TRACE=1` 启用 `algo/trace_algo_process_<pid>.jsonl` 异步双缓冲写盘，实时记录 `BitwiseXor`/`BitwiseAnd`/`BitwiseOr`/`ShiftLeft`/`ShiftRight`/`ShiftRightLogical`/`BitwiseNot`/`Add`/`Sub`/`Mul`/`Div`/`Mod`（含 `*Smi`、64 位 `BigInt` 及 `Math.imul`）的精确 `lhs` / `rhs` / `res` 与十六进制表示；MCP 在 `algo` / `jscall-opcode` 档自动注入 `--js-flags=--no-sparkplug --no-maglev --no-turbofan`，杜绝热点循环 JIT 逃逸。
  2. **编解码与内存边界锚点**：在 V8 C++ builtin 捕获 `JSON.stringify`/`JSON.parse`/`encodeURIComponent`/`decodeURIComponent`（`full` 档默认开启 `MOZ_DOM_ALGO_ANCHORS=1`），并在 `algo` 档捕获 `String.charCodeAt`/`codePointAt`/`fromCharCode`/`TypedArray.*`/`DataView.*`，与 `run.jsonl` 中已有的 `btoa`/`atob`/`TextEncoder`/`TextDecoder`/`SubtleCrypto`/`getRandomValues` 统一对齐，快速锁定“明文 → 压缩 → 加密 → 编码”区间。
  3. **发包 Sink 与全局单调 `seq` 强绑定**：`algo`、`run.jsonl`、`wasm`、`ws_bind`、`net_sink` 共享同一进程级单调 `DOMTraceNextSeq()` 序号空间，`request_conversion.cc` 在每次渲染进程发包时实时写入 `net_sink`（含精确 `seq`、`origin_call_id`、`method`、`url`）。
  4. **JS VM 分发器标记与 S-Box 查表捕获**：记录 `SwitchOnSmiNoFeedback` 为 `vm_dispatch`（供 MCP 自动折叠 VM 调度与相邻 `sp++` 噪声），并记录 `GetKeyedProperty` / `SetKeyedProperty` 对 `TypedArray`/`Array`/`String` 的查表键与结果值（直出 `sbox[i ^ k]`）。
  5. **Wasm 导出函数线性内存前后快照（`MOZ_DOM_WASM_MEM_BYTES`，默认 `256`）**：在 `js_to_wasm` 调用前后通过 GC 安全的 `BackingStore` 对指针型 `i32`/`i64` 入参与返回值自动抓取线性内存 `pre_hex` / `post_hex` / `changed` / `diff_bytes`。
- **`trace-mcp-ts v0.8.0`（35 → 36 工具）**：
  - **新增 `algo` 跟踪档位**与 **`slice_algo_trace`**（工具 #36）：支持按 `request_key`、`sink_seq_id` 或 `sink_type`+`url_contains` 倒推切片，提供 `mode="anchors"|"ops_and_io"|"wasm_io"|"all"` 与 `filter_vm_noise=true` 自动折叠 VM 分发噪声，并自动合并 `algo` / `domtrace` 编解码与发包 / `wasm` 内存快照并回填函数名；
  - `get_summary`/`get_records`/`search_all`/`browser_stop` 全面接入 `algo` 通道；顺带修复纯二进制 POST 在 `request_body="text"` 下的 `post_body_binary` 标注及多 Realm PID 下脚本流 `realm_kind` 消歧。

### `v0.7.0`（2026-12-04，跨进程 JSONL 原子写盘与请求归因内核加固 + `trace-mcp-ts` 34 → 35 工具与 6 项取证缺陷修复）
- **发行包**：`TraceChromium-v0.7.0-149.0.7796.0-arm64-mac.zip`
- **Chromium 内核加固**：
  - **跨进程 `>16 KiB` 原子追加写盘（F5）**：`DOMTraceWriterService` 取消 libc 16 KiB 分块缓冲（`setvbuf(_IONBF)`），改为 `::flock(fd, LOCK_EX)` + 原始 `::write(fd, ...)` 循环原子写入，彻底消除多渲染进程并发写入 `>16 KiB` / `>64 KiB` 多字节 Unicode 记录时的行交错污染（双进程并发 76 KiB Unicode 压测 `invalid=0`）。
  - **URLLoader 请求来源分类（L1）**：`http_packet/index.jsonl` 新增 `requestKind`（`navigation` / `script` / `worker` / `style` / `image` / `font` / `fetch_or_xhr` / `browser_or_background` / `subresource`），精准区分导航、子资源、JS `fetch`/XHR 与浏览器后台请求。
- **`trace-mcp-ts v0.7.0`（34 → 35 工具）**：
  - **新增工具 #35 `get_object_detail`（L2）**：面向已停止会话的离线宿主对象详情查询（汇总 `created_by`、`owner`、访问成员、`reflect` 反射证据与 `instrumented_interfaces.json` 声明成员，并以显式 `coverage` 字段区分 `observed_via_reflect` / `available` / `not_collected`，绝不猜测未采字段）。
  - **F1 稀疏过滤分页游标推进**：修复 `get_records` 稀疏命中超过 200,000 行扫描预算时 `next_cursor` 原地停滞问题，新增 `scanned_lines`、`scan_limited` 与 `cursor_advanced`。
  - **F2 请求体独立模式与截断元信息**：`get_request_detail` 新增独立 `request_body`（`"text"|"base64"|"none"|"save"`）、`request_body_max_bytes` 与 `save_request_to`，UTF-8 码点边界安全切片，始终输出 `post_text_truncated`、`post_returned_bytes`、`post_total_bytes`、`post_sha256`（及 `post_saved_path`）。
  - **F3 熵源摘要精确分类**：`get_summary` 升级侧车缓存至 v2（自动失效旧缓存），对 `entropy` 通道按 `source` 输出 `source_histogram`（`Math.random` / `Date.now` / `performance.now` / `crypto.randomUUID` / `crypto.getRandomValues`），`type_histogram` 归类为 `entropy` 而非 `unknown`。
  - **F4 Canvas/Context 对象 ID 分离**：`get_canvas_sequences` 跨 `HTMLCanvasElement.getContext` / `OffscreenCanvas.getContext` 追踪真实宿主画布 ID，分离 `canvas_object_id` 与 `context_object_id`（WebGL 同样解析宿主画布，未观测到则显式返回 `null` + `owner_resolution_reason`，WebAudio 改用 `owner_object_id`）。
  - **F6 `browser_stop` 固定预算返回**：新增 `include_files`（默认 `false`）、`max_files`（默认 `25`）、`action_completed: true`、`total_files`、`total_bytes`、`by_category` 与 `inventory_truncated`，彻底消除大目录停止时 134KB+ 响应溢出。
  - **L1 HTTP 关联置信度**：`get_http_flows` 透传 `request_kind` 并新增 `correlation_confidence`（`kernel_exact` / `inferred` / `none`）与 `correlation_missing_reason`。

### `v0.6.0`（2026-12-03，Chromium 内核异步 `jscall` 与 Promise 血缘升级 + `trace-mcp-ts` GB 级流式架构与 32 → 34 工具）
- **发行包**：`TraceChromium-v0.6.0-149.0.7796.0-arm64-mac.zip`
- **Chromium 内核升级**：
  - **双缓冲异步 `jscall` 写盘（`MOZ_DOM_JSCALL_ASYNC=1` 默认开启）+ 抽样 + 背压自降级**：将 `jscall` `.jsonl`/`.bin` 写入移出渲染主线程（批量 25ms / 64KB / 1024 槽落盘，`atexit` 全量刷盘零尾损），`FUNC_DETAIL_LIMIT=0` 热循环主线程耗时降低 **10x**（751ms → 75ms）；新增 `MOZ_DOM_JSCALL_SAMPLE_EVERY` 抽样、`MOZ_DOM_JSCALL_QUEUE_MAX_BYTES` 高水位自动降级（写 `jscall_degraded`）及 `MOZ_DOM_TRACE_STACK_DEPTH` 栈深上限。
  - **Promise `.then()` 异步因果血缘**：`promise_settle` 新增 `registered_by_call_id`、`registered_at_seq` 与 `register_stack`；紧随微任务执行的 `.then()` 回调在 `jscall` 行自动附带 `async_origin_call_id`、`async_call_seq` 与 `async_promise_id`。
- **`trace-mcp-ts v0.6.0`（32 → 34 工具）**：
  - **GB 级流式 O(1) 内存架构**：重写 `get_summary`（1MiB 流式 + `_mcp_summary_cache.json` 缓存 + `>16MB` `.bin` O(1) 槽数 + `degraded` 标志）、`get_records`（流式 + `_mcp_seq_index.json` 字节索引快速跳转）与 `browser_stop`（大文件跳过逐行扫描），144MB/100万行实测 `get_summary` 缓存命中 **1ms**、`get_records` 索引跳转 **3ms**。
  - **新增 2 个工具**：**`get_calls_by_func`**（按 `func_id` 查全量调用与聚合）与 **`search_all`**（跨 7 类日志流式全文/正则检索 + `export_path` JSONL 导出）。
  - **过滤与取证增强**：`get_records` 新增通配符 `interface`、`interfaces`/`exclude_interfaces`/`members`/`until_seq`/`worker_instance_id`/`exception_name`/`stack_func`/`stack_col_gte|lte`/`exclude_fields`，修复 `where.*.contains` 对象匹配与 `max_bytes_per_field=0` 不截断；`get_decision_probe` 默认 `detail="summary"` 并支持 `exclude`/`args_path`/`args_equals`/`after_window_size`；`get_messages` 新增 `data_event`/`channel`/`direction`/`include_payload`/`max_preview_bytes`；`get_call_detail` 新增 `ancestors` 简写与 `include_exceptions`；`get_blob` 新增 `list`/`min_nonzero`/`verify_sha256`；`get_http_flows` 支持 `url_regex`、`get_request_detail` 自动标注 `encrypted_body: true`；`list_scripts` 支持 `parent_document_url`/`context_id`/`trigger_func_id`；配套 Skill `scripts/trace_query.py` 新增 `decision-probe` 与 `canvas-sequences`。

### `v0.5.1`（2026-12-03，`trace-mcp-ts` 多 Agent 并发隔离加固与默认有头模式）
- **多 Agent 并发安全隔离**：HTTP 模式下按 `Mcp-Session-Id`（`AsyncLocalStorage`）自动绑定各 Agent 自己的默认浏览器 `session_id`，双 Agent 同时启停/操作浏览器省略 `session_id` 也不会串台；存在 ≥ 2 个运行中会话且客户端未绑定时显式报错拒绝，杜绝静默误操作。
- **全异步非阻塞启停与端口防冲突**：`browser_start` / `browser_stop` 改为纯异步非阻塞实现（Node `net` 端口预留去重表 + 原生 `http.get` 探活），双 Agent 同时启停浏览器互不阻塞事件循环；`sessions.json` / `shell-config.json` / `mcp-port.json` 改用唯一 `.tmp.<pid>.<rand>` 原子写，消除多进程竞态。
- **默认有头模式（`headless: false`）**：`browser_start` 与默认配置均改为 `headless: false`（默认真实窗口 + Apple Metal GPU + `navigator.webdriver === false`），仅特殊场景显式传 `headless: true`。

### `v0.5.0`（2026-12-02，Chromium `149.0.7796.0` 内核全平台对象与入/出参类型体系升级 + `trace-mcp-ts` 29 → 32 工具）
- **发行包**：`TraceChromium-v0.5.0-149.0.7796.0-arm64-mac.zip`
- **Chromium 内核全平台值与类型体系升级**：
  - **入参/出参精确类型与对象身份全量记录**：每条记录统一输出 `value_type`（精确 V8 类型/宿主类名），`call`/`construct` 同步输出 `arg_types`（1:1 对齐 `args`）、`argObjs`（全部对象入参的 `{index, id, class}`）与 `argBuffers`（含 `gl.readPixels`/`crypto.getRandomValues`/`AudioBuffer.copyFromChannel`/`FileSystemSyncAccessHandle.read` 等原地出参缓冲区调用后完整内容）；补齐 `BigInt`/`RegExp`/`Function`/`SharedArrayBuffer` 序列化。
  - **TypedArray / ArrayBuffer / DataView 数值展开与内容寻址落盘**：支持 IEEE-754 `Float16Array`、`Float32Array`、`Float64Array`、`Uint8ClampedArray` 等全类型解码，输出按元素类型解码的 `head`（前 32 数值）、`stats: {min, max, nonZero}` 与 SHA256 内容寻址落盘引用 `full_ref: "blobs/<sha256_16>_<len>.bin"`（可用 `MOZ_DOM_TRACE_BLOB_MAX_BYTES` 调整上限，默认 4MB）。
  - **60+ Web API 宿主值对象全量展开 & 集合快照**：覆盖 Canvas（`ImageData` 自动附带像素 `bufferSummary`+`full_ref`、`ImageBitmap`、`TextMetrics` 12 字段）、WebGPU（`GPUAdapter`/`GPUAdapterInfo`/`GPUSupportedLimits` 31 项限值）、WebAudio（`AudioBuffer`/`AudioDestinationNode`/`AudioParam`/`AnalyserNode`/`DynamicsCompressorNode`）、WebRTC/Media/Devices/Crypto/Storage/Performance/CSSOM 与细粒度 DOM 事件，以及 `DOMRectList`/`RTCStatsReport`/`FormData` 等集合自动 `entriesSnapshot`。
  - **Error / DOMException 完整形态 & Promise 生命周期**：所有同步异常（`exception_detail`）与异步 Promise reject（`rejected_reason`）完整记录 `{name, message, code}`；`WatchPromise` 覆盖 `call` 与 Promise-returning `get`，使用 `GetCreationContext` 避免跨 iframe 丢失 settle，并通过 `call_seq` + `promise_id` 双向绑定。
- **`trace-mcp-ts` 升级至 `0.5.0`（29 → 32 工具）**：
  - 新增 **`get_blob`**（支持 `float16`/`float32`/`uint8clamped` 等 12 种 dtype 分页解码与 `hex`/`base64` 读取）、**`get_canvas_sequences`**（支持 `canvas2d`/`webgl`/`webaudio` 三类状态机按读回切分 `draw_sequence_id` 并拉取完整操作指令）与 **`get_decision_probe`**（按决策 `seq` 或 `postMessage` 关键字回溯前 N 条同 Realm 及其 Worker 宿主读取）。
  - 通用 **`ObjectLineageIndex`**：`get_records` 自动为任意对象访问与 `promise_settle` 附带 `object_lineage`（如 `CSSStyleDeclaration.get fontFamily` 直接带 `target_element_id`、`FontFace.load` settle 直接带构造字体名、`MediaQueryList.get matches` 直接带媒体查询串）；`measureText` 自动回填 `context_state`；`compact` 模式保留 `< 512B` 小对象（如 `DOMRect` 8 字段）不截断。
  - `get_api_footprint` 支持 `include_workers_of` 合并 Worker 读取、独立 `worker_instance_id` 与 `cursor`/`next_cursor` 真分页；`get_call_detail` 新增 `direction: "ancestors"|"both"` 分支前回溯；`get_messages` 补充 `sender_call_id` / `receiver_call_id` / `receiver_task_id`；`browser_navigate` 支持 `preload_script`（CDP `Page.addScriptToEvaluateOnNewDocument`）。

### `v0.4.0`（2026-12-02，`trace-mcp-ts` 归属正确性、消息生命周期、脚本溯源与值规范化修复）
- **T01 Worker HTTP 执行 Realm 精确归属**：通过 `(origin_pid, origin_call_id)` 与线程 `tid` 关联解析真实执行上下文，区分 `realm_kind`（`execution_realm_id` / `execution_context_id`）与 `creator_realm_kind`（如 `worker` 执行 vs `iframe` 创建），避免共享 PID 下误标为 `iframe`。
- **T02 / T03 / T06 跨 Realm 消息生命周期修复**：`get_messages` 强制通道类型与 `target_origin` 兼容（Worker 消息绝不与 Window 心跳误配对）、按 `eventId` 归并多 listener 为单条 delivery（`listener_count`）、严格区分 `Worker` 句柄对象回调（所属 `window`/`iframe`）与 `WorkerGlobalScope` 回调（`worker`），并将抛异常的 `postMessage` 隔离到 `failed_attempts`（不计入 `total_sends`）；`get_api_footprint` 补充 `attempts`/`succeeded`/`failed`/`sample_exception`。
- **T04 脚本 `1 → N` 源码溯源**：`list_scripts` 综合解压后 HTTP SHA256、HTML 内联 `<script>` SHA256、Blob Worker 创建调用与各 PID `dict.jsonl` 函数定位，完整关联跨 Window/iframe/Worker 的同 hash 脚本实例，未匹配项显式标注 `provenance_status: "unknown"` 与 `unknown_reason`。
- **T05 统一 JSON 值规范化层**：`get_records` 的 `raw`、`aggregate`（点路径 `group_by`）、`where` 与 `fields` 共享同一套无副作用 JSON 解析器，严格区分正常值、显式 `null`、`<invalid_json>` 与 `<missing>`。
- **Worker 生命周期追踪**：`get_summary` 新增 `worker_instances`（`terminated_before_init` / `initialized` / `initialized_and_terminated` + `blob_source`）。

### `v0.3.0`（2026-12-01，`trace-mcp-ts` MCP 服务全面增强，21 → 29 工具）
- **新增 8 个高阶聚合与诊断工具**：
  - `get_api_footprint`：服务端按 Realm（`window`/`iframe`/`worker`/`about_blank`）流式聚合宿主 API 调用面（<50KB 覆盖整 125MB `run.jsonl`）。
  - `list_scripts`：一次性枚举 `script`/`eval`/`worker`/`wasm`/`html` 资产，回显 `padding_bytes`/`effective_bytes`/`max_line_len`/`func_id_range` 与 eval 触发 `call_id`。
  - `get_roots` & `get_root_causes`：输出 root 调用时间线及推断的调度来源 `scheduled_by`（`timeout`/`interval`/`event`/`microtask`/`raf`/`script`）。
  - `get_exceptions`：按签名去重的 `exception_throw` 异常清单（含 `caught`/`uncaught`、首次/末次时间戳与频次）。
  - `diff_sessions`：按归一化 URL 快速比对两次会话的脚本/HTML 版本变更（`changed`/`added`/`removed`）。
  - `get_messages`：跨 Realm 的 `postMessage` 收发配对时间线（`from_context`、`to_context`、`target_origin`、`delivery_latency_ms`）。
  - `snapshot_scripts`：一键导出当前会话脚本/解压 HTML/去空白 eval/Wasm 资产与 `manifest.json`。
- **现有工具体验与体积控制升级**：
  - `get_summary` 补齐 `http_packet` 汇总与 `realms` 清单；
  - `get_records` 新增 `mode: "aggregate"`（服务端 `group_by`）、`mode: "timeline"`（Cookie/Storage 时间线）、Realm 字段注入（`execution_context_url`/`frame_url`/`realm_kind`）与通用 `fields`/`where`/`max_bytes_per_field`；
  - `get_script_source` 新增 `byte_range: [start, end]` 与 `around_col: {line, col, radius}`，解决超长单行压缩脚本读取；
  - `get_http_flows` 精简默认 `compact` 体积（61 条流从 90.8KB 降至 25.8KB）并支持 `fields`/`where`；`get_request_detail` 新增单选 `body: "text"|"base64"|"none"|"save"` 消除 3 倍冗余；
  - `wait_for` 修复 URLLoader 直读流计数，拆分 `total_flow_count`/`new_flow_count` 并回显 `satisfied_conditions`；
  - 超限输出自动落盘至 `<trace_root>/_mcp_overflow/` 并回显字段体积归因及 `jq`/`scripts/trace_query.py` 命令。

### `v0.2.0`（2026-12-01，基于 Chromium `149.0.7796.0` arm64）
- **发行包**：`TraceChromium-v0.2.0-149.0.7796.0-arm64-mac.zip`
- **核心更新**：
  1. **函数级 `func_id` 字典细化**：`.dict.jsonl` 下沉至 `SharedFunctionInfo` 函数粒度（`(script_id << 32) | func_offset`），同一脚本内各函数拥有独立 `func_id`、真实函数名、1-based 行号与 0-based 列号。
  2. **热循环滑动窗口聚合（`call_aggregate`）与体积熔断（`jscall_overflow`）**：单函数非顶层调用超过 `MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT`（默认 320）后自动聚合，顶层根调用永不折叠、子副作用穿透继承最近已记录祖先 `call_id`（实测 Cloudflare Turnstile 全量会话 `jscall` 体积从 8.2 GB 降至 146 MB，`depth_mismatches=0`、`unresolved_effects=0`、`domtrace` `no_js_frame=0`）。
  3. **UTF-8 码点边界安全截断**：修复 `Window.atob` 等超长多字节字符串在 `MOZ_DOM_TRACE_MAX_VALUE_BYTES` 截断处的 UTF-8 序列完整性，全通道 `bad_utf8=0, bad_json=0`。
  4. **V8 命名/索引拦截器与宿主对象/集合字段展开**：`CSSStyleDeclaration` 等拦截器真实接口名还原；`Location`、`DOMRect`、`TextMetrics`、`RTCIceCandidate`、`PerformanceEntry`、`Screen`、`ValidityState` 等标量字段直接展开；`NodeList`、`HTMLCollection`、`DOMTokenList`、`CSSRuleList`、`StyleSheetList` 等补齐 `entriesSnapshot`；移除冗余 `valueJson`。
  5. **异常、存储与子通道完备性**：默认开启 `exception_throw`（含 `caught: true` 与结构化调用栈）；修复 `storageOps`（`localStorage.getItem`/`setItem`）录制与 `origin_call_id` 挂载；预创建 `wasm/` 与 `websocket_*.jsonl`；支持 `instrumented_interfaces.json` 自检清单。
  6. **MCP 服务升级至 `0.2.0`**：解决 28 万+ 节点调用树 `get_call_tree` 参数栈溢出问题，支持多进程节点预算均衡与完整 `extra_env` 工具 Schema 文档。

### `v0.1.0`（Tag: `macos-arm64-149.0.7796.0`）
- 初始版本：合并 Streamable HTTP 与 stdio 双传输层至 `trace-mcp-ts`，提供 21 个 MCP 工具与 Chromium `149.0.7796.0` 初版追踪内核。

---

<a id="english"></a>

# TraceChrome (English)

<p>
  <a href="#chinese">中文</a> | <strong><a href="#english">English</a></strong>
</p>

TraceChrome is a macOS Apple Silicon browser distribution (`Chromium.app`) engineered for kernel-level browser behavior tracing, Web security research, and high-fidelity JavaScript runtime analysis, paired with a pure-Node MCP server (`trace-mcp-ts`) supporting both Streamable HTTP and stdio transports.

Prebuilt macOS arm64 browser binaries (latest version: **`v0.8.0`**, based on Chromium `149.0.7796.0`) are available directly on [GitHub Releases (`v0.8.0` Latest)](https://github.com/ricowu0125/TraceChrome/releases/tag/v0.8.0).

---

## Repository Structure

| Path | Description |
|---|---|
| `trace-mcp-ts/` | Core MCP server (`v0.8.0`) with dual Streamable HTTP & stdio transports (**36 tools** covering multi-agent isolation, headed default, 8 profiles including **`algo` pure-compute mode** with automatic V8 JIT suppression + **`slice_algo_trace`** sink-anchored backward slicing, Wasm pre/post Linear Memory snapshots, GB-scale streaming summary/sparse-cursor indexing, fixed-budget `browser_stop`, minimal CDP navigation + `preload_script`, `eval_js`, causal call trees, root scheduling, ancestor & `func_id` queries, offline `get_object_detail`, cross-log `search_all`, per-realm+worker host API footprints with cursor pagination, `1→N` script provenance & byte slicing, binary blob list/verify/decode, `Canvas/WebGL/WebAudio` sequence grouping, decision-window probes, deduplicated exceptions, cross-session diff, cross-realm postMessage correlation, HTTP/WebSocket with `request_kind` & independent POST body modes, and Wasm trace inspection; HTTP entry `node dist/node-main.js`, stdio entry `node dist/server-main.js`) |
| `tracechrome-runtime-analysis/` | Companion Agent Skill for Web security research & browser runtime analysis (integrating the 36-tool TraceChrome MCP forensics & `algo`/`slice_algo_trace` workflow, dual local runtime backends — default Node `assets/rtproxy.js` + optional Python `iv8` C++ V8 runtime guide — streaming `scripts/trace_query.py`, 21 standard DOM/BOM spec cards, and strict evidence gates) |
| `README.md` | Bilingual (Chinese & English) documentation covering installation, full configuration reference, and the 36-tool MCP manual |

---

## 1. Installation & Starting the MCP Server

On Apple Silicon Macs (macOS 12+, Node 18+), download `Chromium.app` from GitHub Releases and build `trace-mcp-ts`.

### 1.1 Download & Prepare `Chromium.app` (Current Version: `v0.8.0`)

Download `TraceChromium-v0.8.0-149.0.7796.0-arm64-mac.zip` from [GitHub Releases (`v0.8.0` Latest)](https://github.com/ricowu0125/TraceChrome/releases/tag/v0.8.0) and unzip it to obtain `Chromium.app` (check `Chromium.app/Contents/TraceChrome-VERSION.txt` for build version details).

> **Note**:
> - The release binary uses linker ad-hoc signing and is not notarized. If macOS Gatekeeper blocks the first launch, clear the quarantine attribute:
>   ```bash
>   xattr -dr com.apple.quarantine /absolute/path/to/Chromium.app
>   # or
>   xattr -cr /absolute/path/to/Chromium.app
>   ```

### 1.2 Install & Build `trace-mcp-ts`

```bash
cd trace-mcp-ts
npm install && npm run build && npm test
```

### 1.3 Start the MCP Server (Streamable HTTP / stdio)

#### Option A: Persistent Streamable HTTP Daemon (Recommended for multi-agent sharing)

```bash
cd trace-mcp-ts
TRACE_MCP_PORT=60148 \
node dist/node-main.js \
  --data-dir "$HOME/Library/Application Support/trace-shell" \
  --chrome-bin "/absolute/path/to/Chromium.app/Contents/MacOS/Chromium"
```

- On startup, stdout prints `@MCP_READY http://127.0.0.1:60148/mcp <discovery-path>`.
- The active endpoint is also persisted to `<data-dir>/mcp-port.json` (`url`, `port`, `pid`).
- Health check: `curl http://127.0.0.1:60148/mcp` returns `{"ok":true,"server":"trace","version":"0.2.0","protocol":"2025-03-26","sessions":0}`.

**Complete CLI Flags & Environment Variables for `node dist/node-main.js`**:

| Flag / Env Var | Default | Description |
|---|---|---|
| `TRACE_MCP_PORT` (env) | Random free port (commonly `60148`) | HTTP MCP server port (binds to `127.0.0.1` only) |
| `--data-dir <DIR>` | `./shell-data` | Directory for persisted config (`config.json`), port discovery (`mcp-port.json`), and default session storage |
| `--chrome-bin <PATH>` | Auto-detected | Absolute path to `Chromium.app/Contents/MacOS/Chromium` (persisted to `<data-dir>/config.json`) |
| `--trace-dir <DIR>` | `~/Downloads/TraceChromeLog` | Override root directory for trace session logs (each session writes to `<trace-dir>/sessions/<timestamp>-<session_id>/`) |
| `--profile <GEAR>` | `full` | Default trace profile for UI / `--auto-start` |
| `--auto-start [URL]` | Disabled | Automatically launch a traced browser session right after the HTTP server boots |
| `--quit-after <MS>` | Disabled | Gracefully stop all sessions and exit after `<MS>` milliseconds (useful for automation) |

#### Option B: Standard I/O (stdio) Mode

For clients that spawn the MCP server directly as a stdio subprocess:

```bash
TRACE_CHROME_BIN="/absolute/path/to/Chromium.app/Contents/MacOS/Chromium" \
TRACE_MCP_ROOT="$HOME/Downloads/TraceChromeLog" \
node /absolute/path/to/trace-mcp-ts/dist/server-main.js
```

### 1.4 Register with AI Agents (Claude Code / Grok CLI / Cursor / Antigravity)

Once `GET http://127.0.0.1:60148/mcp` returns `ok: true`, register the server with your client:

```bash
# Claude Code
claude mcp add --transport http trace http://127.0.0.1:60148/mcp

# Grok CLI
grok mcp add --transport http --scope user trace http://127.0.0.1:60148/mcp
```

### 1.5 Install the Companion Runtime-Analysis Skill (`tracechrome-runtime-analysis`)

This repository ships a dedicated Web security research & browser runtime-analysis Skill in `tracechrome-runtime-analysis/`, providing:
- **21-Tool TraceChrome MCP Forensics Workflow**: `browser_start(profile="full")` -> `get_http_flows` / `get_request_detail` -> `get_call_tree` / `get_call_detail` -> `get_records(..., mode="raw")`, turning real Chromium kernel traces directly into actionable host-compatibility ground truth.
- **Local Node Host Observation Loop**: Ships a fixed `assets/rtproxy.js` (structured `proxylog.jsonl` output, Symbol-safe serialization, WeakMap-based `fun_to_native` preventing `Object.getOwnPropertySymbols` leaks), plus `assets/native_to_string.js`, `assets/node-v8-undetectable-addon/`, and `scripts/trace_query.py`.
- **Standard Spec Cards & Architecture Guardrails**: 21 standard Web API / DOM / BOM spec cards (`references/env-objects/`), a single lean de-biased client-runtime architecture cheatsheet (`references/runtime-architecture-patterns.md` — designed for strong base models + high-precision traces without stale site-specific values), and strict evidence & no-VM-instrumentation guardrails.

Copy or symlink `tracechrome-runtime-analysis/` into your Agent's skills directory:

```bash
# 1. Antigravity (global)
mkdir -p ~/.gemini/config/skills
cp -R ./tracechrome-runtime-analysis ~/.gemini/config/skills/tracechrome-runtime-analysis

# 2. Grok CLI (global)
mkdir -p ~/.grok/skills
cp -R ./tracechrome-runtime-analysis ~/.grok/skills/tracechrome-runtime-analysis

# 3. Claude Code (global)
mkdir -p ~/.claude/skills
cp -R ./tracechrome-runtime-analysis ~/.claude/skills/tracechrome-runtime-analysis

# 4. Codex CLI (global)
mkdir -p ~/.codex/skills
cp -R ./tracechrome-runtime-analysis ~/.codex/skills/tracechrome-runtime-analysis

# 5. Workspace-scoped only
mkdir -p ./.agents/skills
cp -R ./tracechrome-runtime-analysis ./.agents/skills/tracechrome-runtime-analysis
```

> **Usage**: Start a new session and ask your Agent to use the `tracechrome-runtime-analysis` skill together with TraceChrome MCP to analyze a target page's JS execution chain and build a standalone Node `code.js` + `test.py`.
> **Note**: Full TraceChrome MCP parameters and `extra_env` tuning are synchronized inside `tracechrome-runtime-analysis/references/tracechrome-mcp-tools.md` — no external proxy setup is needed.

---

## 2. Full Configuration Reference (`trace_profile` & `extra_env`)

Pass `trace_profile` when calling `browser_start` (or `set_trace_config`) to select a preset tier, and pass `extra_env` to override fine-grained `MOZ_DOM_*` kernel variables.

> **Key Mechanics**:
> 1. **Startup-cached semantics**: All `MOZ_DOM_*` environment variables are read once at Chromium process startup and cached in atomics (guaranteeing zero overhead when disabled). **Profiles cannot be hot-swapped at runtime**; call `browser_stop` then `browser_start` to change profiles or `extra_env`.
> 2. **Runtime Dynamic Gate**: The only live runtime toggle is `set_trace_config(gate="open"|"close")` (requires configuring `MOZ_DOM_TRACE_GATE` via `extra_env` at startup).
> 3. **Synchronous Flush by Default**: MCP automatically injects `MOZ_DOM_TRACE_ASYNC="0"` (synchronous write-through to prevent tail loss on kill/crash). For very long sessions, explicitly pass `{"MOZ_DOM_TRACE_ASYNC": "1"}` in `extra_env`.

### 2.1 The 7 `trace_profile` Presets

| Profile | Best For | Enabled Kernel Channels & Env Vars |
|---|---|---|
| `minimal` | Baseline DOM property reads/writes only | `MOZ_DOM_TRACE=1` (`run.jsonl` `get`/`set`/`call`/`construct` only) |
| `dom` | DOM + Events + Storage + Cookies | `minimal` + `MOZ_DOM_EVENT_TRACE_FULL=1` + `MOZ_DOM_STORAGE_TRACE=1` + `MOZ_DOM_STORAGE_IDB_TRACE=1` + `MOZ_DOM_COOKIE_TRACE=1` |
| `jscall` | General JS execution analysis & call-tree causality | `dom` + `MOZ_DOM_JSCALL_TRACE=1` + `MOZ_DOM_JSCALL_SOURCE=1` (writes `jscall/*.jsonl`, `*.bin`, `*.dict.jsonl`, and `script_*.js`/`eval_*.js` sources) |
| `jscall-opcode` | V8 bytecode-level single-step tracing | `jscall` + `MOZ_DOM_JSCALL_OPCODE_TRACE=1` (very large output; pair with `extra_env.MOZ_DOM_JSCALL_OPCODE_URL` to scope to target script URLs) |
| `wasm` | WebAssembly module dumping & JS↔Wasm boundary calls | `jscall` + `MOZ_DOM_WASM_DUMP=1` + `MOZ_DOM_WASM_INSN=1` + `MOZ_DOM_WASM_CALL=1` (dumps `.wasm` binaries, metadata, instructions, and cross-boundary calls) |
| `network` | Kernel-level HTTP/WS capture linked to JS `origin_call_id` | `jscall` + `MOZ_DOM_HTTP_PACKET_TRACE=1` + `MOZ_DOM_HTTP_PACKET_BODY_MAX_BYTES=16777216` + `MOZ_DOM_WS_TRACE=1` (direct `URLLoader` capture with auto gzip/br/deflate decompression) |
| `full` (**default**) | Full-channel Web security research & sandbox telemetry capture (recommended) | Enables **all channels except per-opcode**: `dom` + `jscall` + `wasm` + `network` + `MOZ_DOM_ENTROPY_TRACE=1` (time/RNG/UUID entropy) + `MOZ_DOM_JSCALL_CAUGHT_EXCEPTION=1` (captures swallowed `try/catch` exceptions) + `MOZ_DOM_JSCALL_NATIVE=1` + `MOZ_DOM_TRACE_OPERATORS=1` + `MOZ_DOM_TRACE_INTERNAL=1` + `MOZ_DOM_TRACE_MAX_VALUE_BYTES=16384` + `MOZ_DOM_TRACE_UNFILTER` (disables high-frequency API blacklist) |

### 2.2 Complete `extra_env` Whitelist Reference

Both object-form `trace_profile` and `extra_env` are strictly validated against the `MOZ_DOM_*` whitelist — unknown or misspelled keys throw immediately to prevent silent no-ops.

#### (1) JSCall Call Tree, Hot-Loop Aggregation, Source Dumping & Bytecode

| Env Var | Default | Type / Range | Description |
|---|---|---|---|
| `MOZ_DOM_JSCALL_TRACE` | `"0"` (`"1"` for `jscall`+) | `"1"` / `"0"` | Enable V8 JS function call tracing (`jscall/trace_jscall_process_<pid>.{jsonl,bin,dict.jsonl}`) |
| `MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT` | `"320"` | Non-negative int | **Per-function hot-loop folding threshold (key tuning knob)**:<br>• Keeps full `.bin` slots and `type: "call"` details for the first `N` non-root calls per `(func_id, kind)`; from call `N+1` onward, folds into `type: "call_aggregate"` (`calls`, `total_duration_us`, `p50_us`, `p99_us`, `first_seq`, `last_seq`, `dropped_detail`).<br>• **Zero side-effect loss**: Top-level root calls are never folded; any DOM/HTTP/exception/nested-callee activity inside a folded frame transparently inherits the nearest recorded ancestor's `call_id`.<br>• Set `"5000"` to retain full detail for the first 5,000 calls per function.<br>• Set `"0"` to **disable hot-loop folding completely** and log every single call. |
| `MOZ_DOM_JSCALL_MAX_RECORDS` | `"2000000"` | Non-negative int | Per-process hard cap on `jscall` detail records (emits `{"type":"jscall_overflow","reason":"max_records"}` upon overflow; `"0"` disables cap) |
| `MOZ_DOM_JSCALL_MAX_FILE_BYTES` | `"536870912"` | Bytes | Per-process hard cap on `jscall` `.jsonl` file size (default 512 MB; emits `jscall_overflow` with `reason: "max_file_bytes"`) |
| `MOZ_DOM_JSCALL_SOURCE` | `"0"` (`"1"` for `jscall`+) | `"1"` or URL CSV | Dump executed JS scripts (`script_<sha256>_<len>.js`) and dynamic `eval`/`Function` sources (`eval_<sha256>_<len>.js`). Use `"1"` for all scripts or `"app.js,turnstile"` to filter by URL substring |
| `MOZ_DOM_JSCALL_CAUGHT_EXCEPTION` | `"1"` (with `JSCALL_TRACE`) | `"1"` / `"0"` | Hook V8 `Isolate::Throw` to log all thrown exceptions (`type: "exception_throw"`, with `caught`, `error_name`, `message`, and structured `stack`), including probe exceptions swallowed by `try/catch` |
| `MOZ_DOM_JSCALL_NATIVE` | `"0"` (`"1"` for `full`) | `"1"` / `"0"` | Emit WebIDL native method/constructor calls as `type: "native_call"` lines in `jscall/*.jsonl` (`ref_seq`, `args`, `return_value`) |
| `MOZ_DOM_JSCALL_LIMIT` | `"0"` (unlimited) | Non-negative int | Maximum total `call_id` allocations per process |
| `MOZ_DOM_JSCALL_OPCODE_TRACE` | `"0"` (`"1"` for `jscall-opcode`) | `"1"` / `"0"` | Enable V8 Ignition per-bytecode dispatch tracing |
| `MOZ_DOM_JSCALL_OPCODE_URL` | `""` | URL CSV or `"*"` | Scope bytecode tracing to scripts matching URL substrings (e.g., `"challenge.js"`) |
| `MOZ_DOM_JSCALL_OPCODE_LIMIT` | `"0"` | Non-negative int | Maximum bytecode trace records |

#### (2) Core DOM Tracing (`run.jsonl`) & Value Serialization

| Env Var | Default | Type / Range | Description |
|---|---|---|---|
| `MOZ_DOM_TRACE` | `"1"` | `"1"` / `"0"` | Core WebIDL property `get`/`set`, method `call`, `construct`/`get_constructor`, `promise_settle`, `iterate`, and named/indexed interceptor tracing |
| `MOZ_DOM_TRACE_MAX_VALUE_BYTES` | `"16384"` | `256..16777216` | Max serialized UTF-8 byte budget per string/arg/object in `run.jsonl` (default 16 KB). Truncates safely on **valid UTF-8 codepoint boundaries**, appending `...` inside quotes and marking `"value_truncated": true, "value_total_bytes": N` |
| `MOZ_DOM_TRACE_UNFILTER` | `""` (all exempted in `full`) | Member CSV | Exempt specific members from the default noisy-API blacklist (`requestAnimationFrame,cancelAnimationFrame,clearTimeout,clearInterval,getComputedStyle,scrollTo,scrollBy,getBoundingClientRect`) |
| `MOZ_DOM_TRACE_ASYNC` | `"0"` (injected by MCP) | `"0"` / `"1"` | `"0"` = synchronous write-through; `"1"` = background thread async queue |
| `MOZ_DOM_TRACE_LIMIT` | `"0"` (unlimited) | Non-negative int | Max `run.jsonl` records per process |
| `MOZ_DOM_TRACE_GATE` | `""` | File path | Enable runtime gate file (toggled live via `set_trace_config(gate="open"|"close")`) |
| `MOZ_DOM_TRACE_GATE_POLL_MS` | `"100"` | Milliseconds | Gate file polling interval |
| `MOZ_DOM_TRACE_SELFTEST` | `"0"` | `"1"` / `"0"` | Write `<trace_root>/instrumented_interfaces.json` listing all instrumented WebIDL interfaces & members |
| `MOZ_DOM_TRACE_OPERATORS` / `MOZ_DOM_TRACE_INTERNAL` | `"0"` (`"1"` in `full`) | `"1"` / `"0"` | Record `Reflect` / `Object` / `Intl` metaprogramming & internal hooks |

#### (3) Network Capture (`http_packet/` & `websocket_*.jsonl`)

| Env Var | Default | Type / Range | Description |
|---|---|---|---|
| `MOZ_DOM_HTTP_PACKET_TRACE` | `"0"` (`"1"` in `network`/`full`) | `"1"` / `"0"` | Enable Chromium `URLLoader` kernel-layer HTTP/HTTPS capture (`http_packet/index.jsonl`, `requests/`, `bodies/`) with renderer `origin_pid` & `origin_call_id` and zero CDP fingerprint |
| `MOZ_DOM_HTTP_PACKET_BODY_MAX_BYTES` | `"16777216"` (16 MB) | `256..16777216` | Max bytes stored per request/response body (MCP auto-decompresses gzip/br/deflate into `decompressedText`) |
| `MOZ_DOM_HTTP_PACKET_CAPTURE_URL` | `""` (all URLs) | URL CSV | Filter captured HTTP packets by URL substrings |
| `MOZ_DOM_WS_TRACE` | `"0"` (`"1"` in `network`/`full`) | `"1"` / `"0"` | Capture WebSocket handshakes (`websocket_handshake.jsonl`), frames (`websocket_frames.jsonl`), and renderer `ws_bind` call-site links |
| `MOZ_DOM_WS_MAX_BYTES` | `"65536"` | Bytes | Max payload bytes stored per WebSocket frame |

#### (4) Events, Storage, Cookies, Wasm & Entropy

| Env Var | Default | Description |
|---|---|---|
| `MOZ_DOM_EVENT_TRACE_FULL` / `MOZ_DOM_EVENT_TRACE` | `"1"` for `dom`+ | DOM `event_dispatch`, `eventListenerAdds`, and `eventListenerCalls` (`event/trace_event_process_<pid>.jsonl`) |
| `MOZ_DOM_STORAGE_TRACE` / `MOZ_DOM_STORAGE_IDB_TRACE` | `"1"` for `dom`+ | `localStorage`/`sessionStorage` (`getItem`/`setItem`/`removeItem`/`clear`/`key` with `origin_call_id` and old/new values) & IndexedDB two-phase transactions (`storage/trace_storage_process_<pid>.jsonl`) |
| `MOZ_DOM_COOKIE_TRACE` | `"1"` for `dom`+ | `document.cookie` & HTTP `Set-Cookie` read/write tracing (`cookie/trace_cookie_process_<pid>.jsonl`) |
| `MOZ_DOM_WASM_DUMP` / `MOZ_DOM_WASM_INSN` / `MOZ_DOM_WASM_CALL` | `"1"` for `wasm`/`full` | `.wasm` binary dumping (`wasm/wasm_<sha256>_<len>.wasm`), instruction tracing, and `js_to_wasm`/`wasm_to_js` cross-boundary calls (`wasm/trace_wasm_process_<pid>.jsonl`) |
| `MOZ_DOM_WASM_DUMP_MAX` / `MOZ_DOM_WASM_DUMP_TOTAL` | `8MiB` / `128MiB` | Max single `.wasm` dump size & per-process cumulative `.wasm` quota |
| `MOZ_DOM_ENTROPY_TRACE` | `"1"` for `full` | Deterministic replay entropy tracing (`Date.now`, `performance.now`, `Math.random`, `crypto.getRandomValues` full bytes SHA256+hex, `crypto.randomUUID` -> `entropy/trace_entropy_process_<pid>.jsonl`) |

---

## 3. Complete 21-Tool MCP Manual

`session_id` is optional on most tools: over HTTP, each Agent client (`Mcp-Session-Id`) is automatically bound to its own browser session upon `browser_start` (preventing cross-agent interference); if multiple running sessions exist and the caller is unbound, omitting `session_id` throws an explicit error rather than silently hijacking another Agent's browser.

### 3.1 Browser & Session Lifecycle (10 Tools)

1. **`browser_start`** — Launch Chromium with trace env vars.
   - Params: `url?` (defaults to `"about:blank"` when omitted), `trace_profile?` (`minimal`/`dom`/`jscall`/`jscall-opcode`/`wasm`/`network`/`full` or `MOZ_DOM_*` map, **default `"full"`**), `headless?` (**default `false`** for headed Metal GPU mode with `navigator.webdriver === false`; set `true` only for special headless/CI cases), `extra_env?`, `extra_args?`, `timeout_s?` (default `60`).
   - Returns: `{ session_id, trace_root, chrome_pid, devtools_ws, profile, env_applied, chrome_log }`.
2. **`browser_navigate`** — Minimal-footprint CDP navigation (`Page.navigate` only; **never calls `Runtime.enable`**).
   - Params: `url` (required), `wait_until?` (`"load" | "idle" | "none"`, default `"load"`), `timeout_ms?` (default `30000`), `session_id?`.
3. **`eval_js`** — Evaluate a JS expression in the page context.
   - Params: `expression` (required), `await_promise?` (default `false`), `return_by_value?` (default `true`), `timeout_ms?` (default `10000`), `session_id?`.
4. **`wait_for`** — Event-driven polling wait (avoids blind sleeps).
   - Params: `condition` (`{ new_records_of_type?, call_count_ge?, min_flow_count?, trace_idle_ms?, chrome_exit? }`), `timeout_ms?` (default `15000`), `session_id?`.
5. **`set_trace_config`** — Toggle live gate (`gate: "open" | "close" | null`) or stage `profile` for the next `browser_start`.
6. **`browser_status`** — Live liveness, `pid`, `current_url`, `uptime_s`, process-group `cpu_s` / `mem_bytes`, and `gate_open`.
7. **`browser_stop`** — Send `SIGTERM` (flushing all JSCT slots and `call_aggregate` buckets via `atexit`), wait for file stabilization, and return per-channel file counts and `source_files`.
8. **`list_sessions`** — List all running, stopped, and crashed sessions with `trace_root` and `url_history`.
9. **`get_session_status`** — Per-file line counts, byte sizes, `source_files` inventory, and total `disk_bytes`.
10. **`cleanup_session`** — Permanently delete a stopped session's disk directory (`session_id` required).

### 3.2 Call Tree, Source & Multi-Channel Trace Querying (6 Tools)

11. **`get_summary`** — Global session overview (**always start analysis here**).
    - Params: `log?` (`"all" | "domtrace" | "jscall" | "cookie" | "storage" | "event" | "wasm" | "entropy"`), `session_id?`.
    - Returns line/byte counts, `invalid_lines`, `type_histogram`, `pid_set`, `ts_range`, `call_stats.slowest`, and binary `.bin` slot pairing stats (`jsct`).
12. **`get_call_tree`** — Render causal JS call trees with mounted DOM & HTTP side effects.
    - Params: `pid?`, `format?` (`"text" | "json"`), `max_depth?` (default `6`, max `64`), `max_nodes?` (default `200`, max `2000`), `min_duration_us?`, `focus?`, `root_call_id?`, `include?` (`{ dom, http, exceptions }`).
13. **`get_call_detail`** — Deep-dive into a single `(pid, call_id)` node with parent, top 50 children, mounted `effects.records`, triggered HTTP `flows`, binary `slots` (`opcode`/`pc`), and `source_context` (auto-trimmed for obfuscated whitespace padding).
14. **`get_func_dict`** — Query function-level `func_id` dictionary (`name`, `url`, 1-based `line`, 0-based `column`, 64-bit `key = (script_id << 32) | func_offset`).
15. **`get_script_source`** — Read dumped `script_*.js` or `eval_*.js` files by `sha256`, `func_id`, or `url_contains`, with `line_range`, `max_bytes`, and `trim_leading_whitespace`.
16. **`get_records`** — Cursor-paginated streaming filter across any `.jsonl` channel (`domtrace`, `jscall`, `cookie`, `storage`, `event`, `wasm`, `entropy`).
    - Supports `filters`: `{ type, interface, member, origin_call_id, pid, url_contains, since_seq, text }`.
    - **`mode`**: `"compact"` (default) vs `"raw"` (**use `"mode": "raw"` for full unclipped values, arguments, and complete stacks**).

### 3.3 Network, WebSocket & WebAssembly Tools (5 Tools)

17. **`get_http_flows`** — Filter HTTP/HTTPS flows (`url_contains`, `method`, `status`, `from_cache`, `from_service_worker`, `origin_call_id`; `backend: "urlloader" | "cdp"`).
18. **`get_request_detail`** — Inspect full headers, POST body, SHA256, raw/base64 response body, and auto-decompressed `decompressedText` (gzip/br/deflate) by `request_key`.
19. **`get_websocket_handshakes`** — Inspect WebSocket upgrade URLs, statuses, and headers.
20. **`get_websocket_frames`** — Filter WebSocket frames by `url_contains`, `direction` (`send`/`recv`), and `opcode`, returning base64 `payload_b64`.
21. **`get_wasm`** — Inspect dumped `.wasm` modules (`what: "modules"`), compile metadata (`"meta"`), JS↔Wasm cross-boundary calls (`"calls"`), or instructions (`"insns"`).

---

## 4. Recommended Agent Runtime-Analysis Workflow

1. **High-Fidelity Capture**:
   - Launch with `browser_start(url="...", trace_profile="full", headless=false)` for real Metal GPU, `navigator.webdriver === false`, 16 MB auto-decompressed HTTP capture, entropy recording, caught-exception logging, and function-level call trees.
   - Wait cleanly with `wait_for(condition={"min_flow_count": 5, "trace_idle_ms": 2000})`, then finalize logs with `browser_stop()`.
2. **Top-Down Signature / Encryption Entry Discovery**:
   - Call `get_summary()` to inspect `pid_set` and channel distributions.
   - Call `get_http_flows(filters={"url_contains": "/api/"})` to locate target requests and grab `origin_pid`, `origin_call_id`, and `request_key`.
   - Call `get_request_detail(request_key="...")` to inspect the full request/response baseline.
   - Call `get_call_detail(pid=origin_pid, call_id=origin_call_id)` or `get_call_tree(pid=origin_pid, root_call_id=origin_call_id)` to jump straight to the initiating JS function, line number, source context, and every DOM/Storage/Entropy read along that call chain.
3. **Probing Obfuscated VMs & Environment Traps**:
   - Swallowed probe exceptions: `get_records(log="jscall", filters={"type": ["exception_throw"]}, mode="raw")`.
   - Dynamic `eval` payloads: `get_records(log="jscall", filters={"type": ["eval_call"]}, mode="raw")`.
   - Fingerprint surfaces (CSS/WebGL/Canvas/WebRTC): `get_records(log="domtrace", filters={"interface": "CSSStyleDeclaration"}, mode="raw")`.
   - Hot-loop inspection: `get_records(log="jscall", filters={"type": ["call_aggregate"]}, mode="raw")`. If you need deeper per-call visibility inside a hot VM dispatcher, re-capture with `extra_env: {"MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT": "5000"}` (or `"0"` to disable folding).

---

## 5. Changelog

### `v0.8.0` (2026-12-04, Pure-Compute Algorithm Execution Trace Kernel Upgrade: `algo` Profile, Operand-Valued Ops / S-Box / Codec Anchors / Wasm Linear Memory Snapshots & Tool #36 `slice_algo_trace`)
- **Release Archive**: `TraceChromium-v0.8.0-149.0.7796.0-arm64-mac.zip`
- **Chromium Kernel Algorithm Tracing (5 Upgrades)**:
  1. **Operand-Valued V8 Ignition Operator Tracing + Automatic JIT Suppression**: `MOZ_DOM_ALGO_TRACE=1` writes async-buffered `algo/trace_algo_process_<pid>.jsonl` with exact `lhs`/`rhs`/`res` (and hex) for `BitwiseXor`/`BitwiseAnd`/`BitwiseOr`/`ShiftLeft`/`ShiftRight`/`ShiftRightLogical`/`BitwiseNot`/`Add`/`Sub`/`Mul`/`Div`/`Mod` (including `*Smi`, 64-bit `BigInt`, and `Math.imul`). `algo` / `jscall-opcode` profiles auto-inject `--js-flags=--no-sparkplug --no-maglev --no-turbofan` to prevent JIT tier-up from dropping Ignition traces.
  2. **Codec & Memory Boundary Anchors**: Hooks `JSON.stringify`/`JSON.parse`/`encodeURIComponent`/`decodeURIComponent` in V8 C++ builtins (`MOZ_DOM_ALGO_ANCHORS=1`, enabled by default in `full` and `algo`) plus `String.charCodeAt`/`codePointAt`/`fromCharCode`/`TypedArray.*`/`DataView.*` in `algo`, unified with `run.jsonl` `btoa`/`atob`/`TextEncoder`/`TextDecoder`/`SubtleCrypto`/`getRandomValues`.
  3. **Unified Monotonic `seq` & Network Sink Binding**: `algo`, `run.jsonl`, `wasm`, `ws_bind`, and `net_sink` share `DOMTraceNextSeq()` per renderer process, with `net_sink` emitted on renderer URLLoader dispatch carrying exact `seq`, `origin_call_id`, `method`, and `url`.
  4. **JS VM Dispatch Tagging & S-Box Keyed Lookups**: Tags `SwitchOnSmiNoFeedback` as `vm_dispatch` for noise collapsing, and records `GetKeyedProperty`/`SetKeyedProperty` on `TypedArray`/`Array`/`String` with exact `key` and `val`.
  5. **Wasm Exported Function Pre/Post Linear Memory Snapshots (`MOZ_DOM_WASM_MEM_BYTES`, default `256`)**: Safely snapshots linear memory before and after `js_to_wasm` calls via `BackingStore` (`pre_hex`, `post_hex`, `changed`, `diff_bytes`, plus return-pointer snapshots).
- **`trace-mcp-ts v0.8.0` (35 → 36 Tools)**:
  - Added **`algo`** trace profile and Tool #36 **`slice_algo_trace`** (`request_key` / `sink_seq_id` / `sink_type` backward slicing across `anchors` / `ops_and_io` / `wasm_io` / `all` modes with `filter_vm_noise=true` and `.dict.jsonl` function enrichment);
  - Integrated `algo` channel into `get_summary`/`get_records`/`search_all`/`browser_stop`; added `post_body_binary: true` for binary-only POST bodies in `request_body="text"` mode and improved multi-realm PID script-flow `realm_kind` disambiguation.

### `v0.7.0` (2026-12-04, Cross-Process Atomic JSONL Writer & Request Kind Kernel Hardening + `trace-mcp-ts` 34 → 35 Tools & 6 Forensics Bugfixes)
- **Release Archive**: `TraceChromium-v0.7.0-149.0.7796.0-arm64-mac.zip`
- **Chromium Kernel Hardening**:
  - **Cross-Process Atomic `>16 KiB` JSONL Appends (F5)**: Disabled libc 16 KiB stdio chunking (`setvbuf(_IONBF)`) in `DOMTraceWriterService` and wrapped raw `::write(fd, ...)` loops with POSIX `::flock(fd, LOCK_EX)` / `LOCK_UN`, eliminating multi-process line interleaving on `>16 KiB` / `>64 KiB` Unicode payloads (`invalid=0` under concurrent 76 KiB multi-PID stress tests).
  - **URLLoader Request Kind Classification (L1)**: Added `requestKind` (`navigation` / `script` / `worker` / `style` / `image` / `font` / `fetch_or_xhr` / `browser_or_background` / `subresource`) to `http_packet/index.jsonl`.
- **`trace-mcp-ts v0.7.0` (34 → 35 Tools)**:
  - **New Tool #35 `get_object_detail` (L2)**: Offline host-object inspection on closed sessions (`created_by`, `owner`, accessed members, `reflect` observations, `instrumented_interfaces.json` declared members, and explicit `coverage` flags distinguishing `observed_via_reflect` / `available` / `not_collected`).
  - **F1 Sparse-Filter Cursor Progression**: Fixed `get_records` cursor stagnation past the 200k-line scan budget; added `scanned_lines`, `scan_limited`, and `cursor_advanced`.
  - **F2 Independent Request Body Controls & Truncation Metadata**: Added `request_body` (`"text"|"base64"|"none"|"save"`), `request_body_max_bytes`, and `save_request_to` to `get_request_detail` with UTF-8 codepoint-safe byte slicing and mandatory `post_text_truncated`, `post_returned_bytes`, `post_total_bytes`, and `post_sha256`.
  - **F3 Entropy Summary Classification**: Upgraded `_mcp_summary_cache.json` to v2; `get_summary` now emits `source_histogram` (`Math.random`, `Date.now`, `performance.now`, `crypto.randomUUID`, `crypto.getRandomValues`) and classifies entropy records under `type_histogram.entropy` instead of `unknown`.
  - **F4 Canvas vs. Context Object ID Separation**: `get_canvas_sequences` resolves owning `HTMLCanvasElement` / `OffscreenCanvas` IDs across 2D & WebGL (`canvas_object_id !== context_object_id`), emits `null` + `owner_resolution_reason` when unseen, and uses `owner_object_id` for `webaudio`.
  - **F6 Fixed-Budget `browser_stop`**: Added `include_files` (default `false`), `max_files` (default `25`), `action_completed: true`, `total_files`, `total_bytes`, `by_category`, and `inventory_truncated` to prevent 134KB+ stop-response overflows.
  - **L1 HTTP Correlation Confidence**: `get_http_flows` exposes `request_kind`, `correlation_confidence` (`kernel_exact` / `inferred` / `none`), and `correlation_missing_reason`.

### `v0.6.0` (2026-12-03, Chromium Async `jscall` & Promise Causality Kernel Upgrade + `trace-mcp-ts` GB-Scale Streaming & 32 → 34 Tools)
- **Release Archive**: `TraceChromium-v0.6.0-149.0.7796.0-arm64-mac.zip`
- **Chromium Kernel Upgrades**:
  - **Double-Buffered Async `jscall` Writer (`MOZ_DOM_JSCALL_ASYNC=1` by default) + Sampling + Auto-Degrade**: Moves `jscall` `.jsonl`/`.bin` I/O off the renderer main thread (batched every 25ms / 64KB / 1024 slots with full `atexit` drain), achieving a **10x** main-thread speedup under `FUNC_DETAIL_LIMIT=0` (751ms → 75ms); adds `MOZ_DOM_JSCALL_SAMPLE_EVERY`, `MOZ_DOM_JSCALL_QUEUE_MAX_BYTES` (`jscall_degraded` circuit breaker), and `MOZ_DOM_TRACE_STACK_DEPTH`.
  - **Promise `.then()` Async Causality**: `promise_settle` now emits `registered_by_call_id`, `registered_at_seq`, and `register_stack`; subsequent `.then()` microtask calls in `jscall` carry `async_origin_call_id`, `async_call_seq`, and `async_promise_id`.
- **`trace-mcp-ts v0.6.0` (32 → 34 Tools)**:
  - **GB-Scale Streaming O(1)-Memory Engine**: Rewrote `get_summary` (1MiB streaming + `_mcp_summary_cache.json` + O(1) slot count for `>16MB` `.bin` + `degraded` reporting), `get_records` (streaming + lazy `_mcp_seq_index.json` byte-offset seeking), and `browser_stop` (fast newline counting + `>32MB` skip); 144MB/1M-line benchmark achieves **1ms** cached `get_summary` and **3ms** indexed `get_records`.
  - **2 New Tools**: **`get_calls_by_func`** and **`search_all`** (cross-log streaming substring/regex search with JSONL `export_path`).
  - **Filter & Forensics Upgrades**: Wildcard `interface`, `interfaces`/`exclude_interfaces`/`members`/`until_seq`/`worker_instance_id`/`exception_name`/`stack_func`/`stack_col_gte|lte`/`exclude_fields`, object `where.*.contains` fix, `max_bytes_per_field=0` no-truncation, `get_decision_probe` `detail="summary"` default + `exclude`/`args_path`/`after_window_size`, `get_messages` filters, `get_call_detail` `ancestors` shorthand + `include_exceptions`, `get_blob` list/verify, `get_http_flows` `url_regex`, `get_request_detail` `encrypted_body: true`, `list_scripts` filters, plus `decision-probe` and `canvas-sequences` in `scripts/trace_query.py`.

### `v0.5.1` (2026-12-03, `trace-mcp-ts` Multi-Agent Concurrency Hardening & Headed Default)
- **Multi-Agent Session Isolation**: Binds each HTTP client's `Mcp-Session-Id` (via `AsyncLocalStorage`) to its own browser `session_id` upon `browser_start`, eliminating cross-agent interference when omitting `session_id`; unbound callers targeting ambiguous multiple running sessions receive an explicit error instead of silently hijacking another session.
- **Non-Blocking Async Start/Stop & Collision-Safe Persistence**: Converted `browser_start` and `browser_stop` to fully async non-blocking flows (Node `net` ephemeral port allocation with 15s reservation dedupe + native `http.get` DevTools probe); atomic unique `.tmp.<pid>.<rand>` writes for `sessions.json`, `shell-config.json`, and `mcp-port.json`.
- **Headed Mode by Default (`headless: false`)**: Both `browser_start` and `defaultConfig` now default to `headless: false` (real window, hardware GPU, `navigator.webdriver === false`); pass `headless: true` only for special headless/CI cases.

### `v0.5.0` (2026-12-02, Chromium `149.0.7796.0` Full-Platform Object/Type/Blob Kernel Upgrade + `trace-mcp-ts` 29 → 32 Tools)
- **Release Archive**: `TraceChromium-v0.5.0-149.0.7796.0-arm64-mac.zip`
- **Chromium Kernel Value, Type & Binary Blob Upgrades**:
  - **Explicit Input/Output Types & Object Identity**: Every record now emits `value_type`; `call`/`construct` records emit `arg_types` (1:1 aligned with `args`), `argObjs` (`{index, id, class}` for all object arguments), and `argBuffers` (including post-call contents of in-place out-param buffers like `gl.readPixels`, `crypto.getRandomValues`, `AudioBuffer.copyFromChannel`, `FileSystemSyncAccessHandle.read`); added `BigInt`, `RegExp`, `Function`, and `SharedArrayBuffer` serialization.
  - **TypedArray / ArrayBuffer / DataView Decoding & Content-Addressable Blob Dumps**: Supports IEEE-754 `Float16Array`, `Float32Array`, `Float64Array`, `Uint8ClampedArray`, and all TypedArray/Buffer views with typed numeric `head` (first 32 elements), `stats: {min, max, nonZero}`, and atomic deduplicated `full_ref: "blobs/<sha256_16>_<len>.bin"` (4 MB per-blob default via `MOZ_DOM_TRACE_BLOB_MAX_BYTES`).
  - **60+ Host Value Objects & Collection Snapshots**: Expands Canvas (`ImageData` with auto pixel `bufferSummary` + `full_ref`, `ImageBitmap`, 12-field `TextMetrics`), WebGPU (`GPUAdapter`, `GPUAdapterInfo`, all 31 `GPUSupportedLimits`), WebAudio (`AudioBuffer`, `AudioDestinationNode`, `AudioParam`, `AnalyserNode`, `DynamicsCompressorNode`), WebRTC/Media/Crypto/Storage/Performance/CSSOM, granular DOM events, and `DOMRectList`/`RTCStatsReport`/`FormData` `entriesSnapshot`.
  - **Structured Error/DOMException & Complete Promise Lifecycle**: Captures `{name, message, code}` on synchronous throws (`exception_detail`) and rejected promises (`rejected_reason`); `WatchPromise` covers both methods and Promise-returning getters via `GetCreationContext` with bidirectional `call_seq` + `promise_id`.
- **`trace-mcp-ts v0.5.0` (29 → 32 Tools)**:
  - Added **`get_blob`** (paginated decoding across 12 dtypes including `float16`/`float32` plus `hex`/`base64`), **`get_canvas_sequences`** (deterministic `draw_sequence_id` grouping across `canvas2d`, `webgl`, and `webaudio`), and **`get_decision_probe`** (preceding host + worker reads before a target decision `seq`/`postMessage`).
  - Generic **`ObjectLineageIndex`** attaches `object_lineage` across all object reads and `promise_settle` records (`target_element_id` for `CSSStyleDeclaration`, font family for `FontFace.load` settle, media query for `MediaQueryList`); `measureText` attaches `context_state`; `compact` mode preserves small objects (`< 512B`, e.g., full 8-field `DOMRect`).
  - `get_api_footprint` adds `include_workers_of`, distinct `worker_instance_id`, and true `cursor`/`next_cursor` pagination; `get_call_detail` adds `direction: "ancestors"|"both"` backward Scripted stack traces; `get_messages` adds `sender_call_id`/`receiver_call_id`/`receiver_task_id`; `browser_navigate` adds `preload_script` (CDP `Page.addScriptToEvaluateOnNewDocument`).

### `v0.4.0` (2026-12-02, `trace-mcp-ts` Realm Attribution, Message Lifecycle, Script Provenance & Value Normalization)
- **T01 Accurate Worker HTTP Execution Realm**: Resolves HTTP flow execution realm via `(origin_pid, origin_call_id)` and `tid`, separating `realm_kind` / `execution_context_id` (`worker`) from `creator_realm_kind` (`iframe`) even when iframe and Worker share one renderer PID.
- **T02 / T03 / T06 Message Lifecycle & Listener Attribution**: `get_messages` enforces strict channel & `target_origin` compatibility (Worker sends never pair with Window heartbeats), deduplicates multi-listener invocations by `eventId` into one delivery (`listener_count`), attributes `Worker`-handle callbacks to the owning `window`/`iframe` realm (vs `WorkerGlobalScope` to `worker`), and separates throwing `postMessage` calls into `failed_attempts` (excluded from `total_sends`); `get_api_footprint` reports `attempts`/`succeeded`/`failed`/`sample_exception`.
- **T04 `1 → N` Script Artifact Provenance**: `list_scripts` correlates decompressed HTTP bodies, HTML inline `<script>` hashes, Blob Worker creators, and per-PID `dict.jsonl` instances across Window/iframe/Worker, reporting explicit `provenance_status: "unknown"` + `unknown_reason` when unresolved.
- **T05 Shared JSON Value Normalization**: `raw`, `aggregate` (`group_by` dot paths), `where`, and `fields` share one deterministic, side-effect-free JSON normalizer distinguishing values, explicit `null`, `<invalid_json>`, and `<missing>`.
- **Worker Lifecycle Tracking**: `get_summary` reports `worker_instances` (`terminated_before_init` / `initialized` / `initialized_and_terminated` with `blob_source`).

### `v0.3.0` (2026-12-01, `trace-mcp-ts` 21 → 29 Tools)
- **8 New Aggregation & Diagnostics Tools**:
  - `get_api_footprint`: Per-realm (`window`/`iframe`/`worker`/`about_blank`) server-side DOM/BOM API footprint (<50KB per realm on 125MB `run.jsonl`).
  - `list_scripts`: Enumerate `script`/`eval`/`worker`/`wasm`/`html` assets with `padding_bytes`, `effective_bytes`, `max_line_len`, `func_id_range`, and eval trigger `call_id`.
  - `get_roots` & `get_root_causes`: Chronological root-call timelines with inferred `scheduled_by` (`timeout`/`interval`/`event`/`microtask`/`raf`/`script`).
  - `get_exceptions`: Signature-deduplicated `exception_throw` query (`caught`/`uncaught`, counts, timestamps).
  - `diff_sessions`: Compact normalized-URL version diff across two sessions (`changed`/`added`/`removed`).
  - `get_messages`: Cross-realm `postMessage` send/receive correlation timeline.
  - `snapshot_scripts`: One-call export of session scripts, decompressed HTML, padding-trimmed evals, and Wasm modules with `manifest.json`.
- **Upgrades to Existing Tools**:
  - `get_summary` now includes `http_packet` summary & detected `realms`;
  - `get_records` adds `mode: "aggregate"`, `mode: "timeline"` (cookie/storage lifecycle), realm enrichment (`execution_context_url`/`frame_url`/`realm_kind`), and generic `fields`/`where`/`max_bytes_per_field`;
  - `get_script_source` adds `byte_range: [start, end]` and `around_col: {line, col, radius}` for minified single-line scripts;
  - `get_http_flows` compact output reduced 3.5× (61 flows: 90.8KB → 25.8KB) with `fields`/`where`; `get_request_detail` introduces single-representation `body: "text"|"base64"|"none"|"save"` eliminating 3× body duplication;
  - `wait_for` fixes URLLoader direct-read flow counting, splits `total_flow_count`/`new_flow_count`, and echoes `satisfied_conditions`;
  - Overflow responses auto-save to `<trace_root>/_mcp_overflow/` with field-level byte attribution and ready-to-run `jq` / `scripts/trace_query.py` commands.

### `v0.2.0` (2026-12-01, Chromium `149.0.7796.0` arm64)
- **Release Archive**: `TraceChromium-v0.2.0-149.0.7796.0-arm64-mac.zip`
- **Highlights**:
  1. **Function-Level `func_id` Dictionary**: `.dict.jsonl` now keys on `SharedFunctionInfo` (`(script_id << 32) | func_offset`), giving every function inside a script its own `func_id`, name, 1-based line, and 0-based column.
  2. **Hot-Loop Sliding Aggregation (`call_aggregate`) & Overflow Circuit Breaker (`jscall_overflow`)**: Non-root calls beyond `MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT` (default 320) fold into statistical aggregates while preserving all top-level roots and transparently attaching inner side effects to the nearest recorded ancestor `call_id` (verified on Cloudflare Turnstile: `jscall` size dropped from 8.2 GB to 146 MB with `depth_mismatches=0`, `unresolved_effects=0`, `domtrace` `no_js_frame=0`).
  3. **UTF-8 Codepoint-Safe Truncation**: Fixed multibyte truncation boundaries in `MOZ_DOM_TRACE_MAX_VALUE_BYTES` (`bad_utf8=0, bad_json=0` across all channels).
  4. **V8 Named/Indexed Interceptors & Host Object/Collection Expansion**: Restored real interface names (e.g., `CSSStyleDeclaration`), expanded scalar fields on `Location`/`DOMRect`/`TextMetrics`/`RTCIceCandidate`/`PerformanceEntry`/`Screen`/`ValidityState`, added `entriesSnapshot` to DOM collections, and removed redundant `valueJson`.
  5. **Exceptions, Storage & Channel Completeness**: Enabled `exception_throw` (with `caught: true` and structured stacks) by default; fixed `storageOps` recording and `origin_call_id` attachment; pre-created `wasm/` and `websocket_*.jsonl`; added `instrumented_interfaces.json` self-test inventory.
  6. **MCP Server `0.2.0` & Companion Skill**: Fixed stack overflow in `get_call_tree` on 280k+ node trees, balanced multi-process node budgets, documented all `extra_env` knobs in tool schemas, and bundled the unified `tracechrome-runtime-analysis` Agent Skill.

### `v0.1.0` (Tag: `macos-arm64-149.0.7796.0`)
- Initial release: unified Streamable HTTP & stdio transports in `trace-mcp-ts` with 21 MCP tools and the initial Chromium `149.0.7796.0` tracing kernel.
