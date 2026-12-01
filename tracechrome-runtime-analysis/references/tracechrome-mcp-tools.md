# TraceChrome MCP 与全通道日志取证手册

本文档指导 Agent 如何通过 **TraceChrome MCP（21 个工具）** 采集并精准查询真实 Chromium（macOS arm64）内核级跟踪证据，彻底替代旧版手工配置 传统手工抓包与外挂浏览器 的方式。

---

## 一、TraceChrome 会话目录与文件布局

每次调用 `browser_start` 会创建一个隔离会话目录 `trace_root`（默认位于 `~/Library/Application Support/trace-shell/traces/sessions/<UTC时间戳>-<session_id>/`）：

```text
<trace_root>/
├── run.jsonl                           # 主 DOM/BOM 追踪日志（get/set/call/construct/get_constructor/promise_settle/iterate/CSSStyleDeclaration 拦截器/context_init）
├── instrumented_interfaces.json        # 已插桩 WebIDL 接口与成员自检清单
├── websocket_handshake.jsonl           # WebSocket 握手请求与响应头
├── websocket_frames.jsonl              # WebSocket 收发帧（direction/opcode/fin/payload_len/payload_b64）
├── http_packet/
│   ├── index.jsonl                     # URLLoader HTTP 索引（含 origin_pid, origin_call_id, requestId, url, method, status, responseSha256）
│   ├── requests/                       # 单条请求完整详情 JSON（请求/响应头、耗时、重定向）
│   └── bodies/                         # 请求体与响应体原字节（最大 16MB，MCP 侧自动解压 gzip/br/deflate）
├── jscall/
│   ├── trace_jscall_process_<pid>.jsonl      # 调用明细(call)、热循环聚合(call_aggregate)、熔断(jscall_overflow)、eval_call、exception_throw、reflect、intl_call、native_call、ws_bind
│   ├── trace_jscall_process_<pid>.bin        # JSCT 16B 二进制 enter/leave 槽位（带 depth/opcode/pc）
│   ├── trace_jscall_process_<pid>.dict.jsonl # 函数级字典（func_id → name/url/line/column/key，低 32 位为函数偏移）
│   ├── script_<sha256>_<len>.js              # 首次执行的页面/外链 JS 源码落盘
│   └── eval_<sha256>_<len>.js                # 动态 eval / new Function 源码落盘
├── cookie/trace_cookie_process_<pid>.jsonl   # document.cookie 与 Set-Cookie 读写/发送决策
├── storage/trace_storage_process_<pid>.jsonl # localStorage/sessionStorage (storageOps, 带 origin_call_id) 与 IndexedDB (indexedDBOps)
├── event/trace_event_process_<pid>.jsonl     # eventListenerAdds / eventListenerCalls / event_dispatch
├── entropy/trace_entropy_process_<pid>.jsonl # Date.now / performance.now / Math.random / crypto.getRandomValues / randomUUID
└── wasm/
    ├── trace_wasm_process_<pid>.jsonl        # wasm_meta / wasm_insn / wasm_call (js_to_wasm, wasm_to_js)
    └── wasm_<sha256>_<len>.wasm              # 落盘的 WebAssembly 二进制模块
```

> **重要结构差异提醒（与旧版 Firefox 笔记的区别）**：
> - 主 DOM 日志在根目录 **`run.jsonl`**（不是 `domtrace/*.jsonl`），且包含 `CSSStyleDeclaration` 命名/索引拦截器与 `Location`/`DOMRect`/`TextMetrics`/`RTCIceCandidate` 等展开字段、以及 `NodeList`/`DOMTokenList`/`CSSRuleList` 等 `entriesSnapshot`。
> - 反射面记录（`type: "reflect"`）、异常抛出（`type: "exception_throw"`，含被 `try/catch` 吞掉的异常）与动态求值记录（`type: "eval_call"`）均统一落在 **`jscall/trace_jscall_process_<pid>.jsonl`** 中，动态脚本源码落在 **`jscall/eval_*.js`**。
> - HTTP 索引位于 **`http_packet/index.jsonl`**，通过 `get_http_flows` / `get_request_detail` 查询即可直接获得 `origin_pid`、`origin_call_id` 和自动解压后的 `decompressedText`。

---

## 二、采集策略：档位选择与 `extra_env` 调优

### 1. 常用启动方式
- **强风控 / Turnstile / WebGPU / 首次全量基线采集（推荐）**：
  ```json
  {
    "url": "https://target.example/",
    "trace_profile": "full",
    "headless": false
  }
  ```
  - `headless: false`：不传 `--headless`，开启真实硬件 GPU，且 **`navigator.webdriver === false`**。
  - `headless: true`：后台静默运行（附加 `--headless --disable-gpu`），仅适合常规轻量页面或简单签名脚本。
- **7 档 `trace_profile`**：
  - `minimal`：仅 DOM `get`/`set`
  - `dom`：DOM + event + storage + cookie
  - `jscall`（默认）：`dom` + JS 调用树 + 字典 + 源码落盘
  - `jscall-opcode`：`jscall` + V8 逐条字节码（体积巨大，务必配合 `extra_env.MOZ_DOM_JSCALL_OPCODE_URL` 限定脚本）
  - `wasm`：`jscall` + Wasm dump/insn/calls
  - `network`：`jscall` + URLLoader 原始报文（16MB 自动解压）+ WebSocket
  - `full`：除逐字节码外的**全部通道** + `entropy` + `exception_throw` + `reflect`/`intl` + 全量 `MOZ_DOM_TRACE_UNFILTER` 豁免

### 2. 关键 `extra_env` 调优参数（仅在 `browser_start` 启动期生效）
| 变量名 | 默认值 | 什么时候需要调整 |
|---|---|---|
| `MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT` | `"320"` | 单函数非顶层调用前 320 次保留完整明细，之后折叠为 `call_aggregate`（顶层根调用永不折叠，子副作用穿透继承祖先 `call_id` 零丢失）。需要追踪高频函数更多轮明细时传 `"5000"`，需要彻底关闭折叠时传 `"0"`。 |
| `MOZ_DOM_JSCALL_MAX_RECORDS` | `"2000000"` | 单进程 `jscall` 明细熔断条数，设为 `"0"` 不限制。 |
| `MOZ_DOM_JSCALL_MAX_FILE_BYTES` | `"536870912"` | 单进程 `jscall` 文件大小上限（默认 512MB）。 |
| `MOZ_DOM_TRACE_MAX_VALUE_BYTES` | `"16384"` | `run.jsonl` 单值截断上限（合法 UTF-8 码点边界截断，支持调大至 `16777216`）。 |
| `MOZ_DOM_HTTP_PACKET_CAPTURE_URL` | `""`（全采） | 仅捕获匹配 URL 子串的 HTTP 报文体，降低磁盘占用。 |
| `MOZ_DOM_TRACE_GATE` | `""` | 指定闸门文件路径，配合 `set_trace_config(gate="open"|"close")` 在运行期动态开关录制。 |
| `MOZ_DOM_TRACE_SELFTEST` | `"0"` | 设为 `"1"` 实时输出 `instrumented_interfaces.json`。 |

### 3. 等待与优雅停止
- 不要盲目 `sleep`：用 `wait_for(condition={"min_flow_count": 5, "trace_idle_ms": 2000}, timeout_ms=20000)` 等待页面流量与日志落盘稳定。
- 采样结束调用 `browser_stop()`（发送 `SIGTERM` 触发内核 `atexit` 冲刷所有挂起槽位与 `call_aggregate` 桶）。

---

## 三、标准 MCP 分析流程（从请求到 JS 再到 DOM 真值）

### 第 1 步：全局体检
调用 `get_summary(log="all")`：
- 查看所有通道行数、`invalid_lines`（应为 `0`）、`pid_set`（区分主页面、OOPiF 验证码 iframe、业务页渲染进程 PID）及 `jsct` 闭合情况。

### 第 2 步：定位目标请求链与发起点
1. 调用 `get_http_flows(filters={"url_contains": "<关键字>"}, mode="full")` 列出目标接口、前置挑战接口和关键脚本请求，获取 `request_key`、`origin_pid`、`origin_call_id`。
2. 调用 `get_request_detail(request_key="...", include_body=true)` 查看完整请求头、Cookie、POST 载荷、响应头与自动解压后的 `decompressedText`。
3. 如涉及 WebSocket，调用 `get_websocket_handshakes()` 与 `get_websocket_frames()`，并在 `jscall` 中查 `type: ["ws_bind"]` 关联发起调用点。

### 第 3 步：因果调用树与源码定位
1. 带着第 2 步拿到的 `(origin_pid, origin_call_id)` 直接钻取：
   - `get_call_detail(pid=origin_pid, call_id=origin_call_id, source_context_lines=10)`：直接拿到函数名、脚本 URL、行号、源码上下文、子调用列表及该调用下挂载的全部 DOM/Cookie/Storage 副作用。
   - `get_call_tree(pid=origin_pid, root_call_id=origin_call_id, max_depth=8, format="text")`：展开局部调用子树。
2. 需要阅读完整目标脚本或动态 `eval` 源码：
   - 先用 `get_func_dict(pid=..., url_contains="...")` 查 `func_id` 与函数名/行列号；
   - 再用 `get_script_source(func_id=..., line_range=[1, 200], trim_leading_whitespace=true)` 分片读取（自动剥离混淆脚本头部的百万空格填充）。

### 第 4 步：提取真实浏览器 DOM/BOM 与状态真值
在将任何环境项写入 `code.js` 前，用 `get_records(..., mode="raw")` 精确复取原始字段（`compact` 模式仅用于浏览导航，不可直接拿截断值写代码）：
- **DOM 属性/方法/构造/拦截器**：`get_records(log="domtrace", filters={"pid": ..., "interface": "CSSStyleDeclaration"|"Navigator"|"Window"|...}, mode="raw")`
- **被吞掉的探测异常**：`get_records(log="jscall", filters={"pid": ..., "type": ["exception_throw"]}, mode="raw")`
- **动态 eval 代码与返回值**：`get_records(log="jscall", filters={"pid": ..., "type": ["eval_call"]}, mode="raw")`
- **Reflect / descriptor / ownKeys 反射面**：`get_records(log="jscall", filters={"pid": ..., "type": ["reflect"]}, mode="raw")`
- **热循环热点统计**：`get_records(log="jscall", filters={"pid": ..., "type": ["call_aggregate"]}, mode="raw")`
- **Storage / Cookie / Event / Entropy**：分别指定 `log="storage" | "cookie" | "event" | "entropy"` 并可按 `origin_call_id` 精确过滤。
- **WebAssembly**：调用 `get_wasm(what="modules"|"meta"|"calls"|"insns")`。

---

## 四、超大离线目录检索（`search / range / get`）

如果需要在离线分析阶段直接检索本地 `trace_root` 中的超大 `.jsonl`（例如需要跨字段正则扫描），禁止全量打开整个文件，应使用三段式检索（可用 `scripts/trace_query.py` 或 `rg`/Python 实现）：
1. **`search`**：按关键字/接口名/seq/call_id 定位候选 `file:line`；
2. **`range`**：围绕 `seq` 或 `call_id` 读取连续小窗口上下文；
3. **`get`**：按 `file:line + json_path` 精确复取原始字段真值用于补环境。


## 5. `v0.3.0` 高阶聚合与诊断工具速查（29 工具小输出优先范式）

推荐顺序：`get_summary` → `get_api_footprint` / `list_scripts` / `get_exceptions` / `get_http_flows(fields=[...])` → 单条 detail。

- **`get_api_footprint(pid?, context_id?, realm_kind?, url_contains?, include_samples?)`**：服务端流式扫描 `run.jsonl`，按 Realm（`window`/`iframe`/`worker`/`about_blank`）分组输出全部唯一 `(interface, member, type)` 调用面（单 Realm < 50KB）。
- **`list_scripts(kind?, url_contains?, pid?)`** + **`get_script_source(sha256, byte_range:[start,end] | around_col:{line,col,radius})`**: 先枚举全部 `script`/`eval`/`worker`/`wasm`/`html`（含 `padding_bytes`、`max_line_len`、`func_id_range`、eval `call_id`），再对超长单行混淆脚本用 `byte_range` 或 `around_col` 精准切片。
- **`get_records(mode:"aggregate"|"timeline", group_by?, fields?, where?, max_bytes_per_field?)`**：`aggregate` 做服务端分组聚合；`timeline` 输出 `cookie`（关联 `http_packet` `Set-Cookie`/`Cookie` 头）或 `storage` 的有序时间线；所有记录均自动附带 `execution_context_url`、`frame_url`、`realm_kind`。
- **`get_roots(pid?, time_range?, focus?)`** / **`get_root_causes(pid?, time_range?)`**：列出 root 调用时间线与推断的 `scheduled_by`（`timeout`/`interval`/`event`/`microtask`/`raf`/`script`）；`get_call_detail` 对 root 调用也会自动附带 `scheduled_by`；`get_call_tree` 支持 `roots_only:true` 并在 `focus` 下回显 `filtered_roots`/`total_roots`。
- **`get_exceptions(pid?, caught?, uncaught?, message_contains?, script_url?, dedupe:true)`**：按签名去重的 `exception_throw` 异常清单。
- **`get_request_detail(request_key, body:"text"|"base64"|"none"|"save", save_to?, fields?)`**：单选 body 形态消除 3 倍重复；大响应体用 `body:"save"` 直写磁盘返回路径与 SHA256。
- **`diff_sessions(session_a, session_b, url_contains?)`**：按归一化 URL 对比两次会话脚本/HTML 变更（`changed`/`added`/`removed`）。
- **`get_messages(pid?, time_range?)`**：关联 `postMessage` 与 `MessageEvent` 收发时间线（`from_context`/`to_context`/`target_origin`/`delivery_latency_ms`）。
- **`snapshot_scripts(out_dir?, include_evals?, trim_eval_padding?)`**：一键导出当前会话全部脚本/解压 HTML/去空白 eval/Wasm 资产及 `manifest.json`。
- **`wait_for`**：已修复 URLLoader 直读流计数，支持 `total_flow_count`、`new_flow_count` 与 `match_mode:"any"|"all"`，返回值明确回显 `initial_flow_count`/`total_flow_count`/`new_flow_count` 与 `satisfied_conditions`。
