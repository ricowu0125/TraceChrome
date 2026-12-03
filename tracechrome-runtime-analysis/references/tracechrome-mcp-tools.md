# TraceChrome MCP 与全通道日志取证手册（`v0.5.0` · 32 工具）

本文档指导 Agent 如何通过 **TraceChrome MCP（`v0.5.0`，32 个工具）** 采集并精准查询真实 Chromium `149.0.7796.0`（macOS arm64）内核级跟踪证据，彻底替代传统手工抓包与外挂浏览器重放方式。

---

## 一、TraceChrome 会话目录与文件布局

每次调用 `browser_start` 会创建一个隔离会话目录 `trace_root`（默认位于 `~/Downloads/TraceChromeLog/sessions/<UTC时间戳>-<session_id>/`，亦可通过 `--trace-dir` 或 `TRACE_MCP_ROOT` 覆盖）：

```text
<trace_root>/
├── run.jsonl                           # 主 DOM/BOM 追踪日志（get/set/call/construct/get_constructor/promise_settle/iterate/CSSStyleDeclaration 拦截器/context_init）
├── blobs/
│   └── <sha256_16>_<byteLength>.bin    # v0.5.0 内容寻址去重二进制落盘（Canvas ImageData 像素、AudioBuffer Float32 样本、SubtleCrypto 摘要、gl.readPixels / crypto.getRandomValues / copyFromChannel / OPFS 原地出参缓冲区；由 bufferSummary.full_ref 引用）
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

### `v0.5.0` 内核 `run.jsonl` 核心字段契约（全平台统一）
- **入参/出参精确类型与对象身份**：
  - 出参统一携带 **`value_type`**（`undefined`/`null`/`boolean`/`number`/`bigint`/`string`/`symbol`/`function`/`array`/`object` 或精确宿主类名）与 **`valueObj`**（`{id, nativeId, class}`）；
  - `call` / `construct` 入参统一携带 **`args`**、1:1 对齐的 **`arg_types`**、对象参数身份数组 **`argObjs: [{index, id, class}]`** 及二进制参数摘要 **`argBuffers: [{index, bufferSummary}]`**（因为 `EmitDomMember` 在原生方法执行完成后触发，`gl.readPixels`、`crypto.getRandomValues`、`AudioBuffer.copyFromChannel`、`AnalyserNode.get*Data`、`FileSystemSyncAccessHandle.read` 等原地出参缓冲区均自动记录**调用后的真实输出内容**）。
- **TypedArray / ArrayBuffer / DataView 数值解码与落盘**：
  - 支持 IEEE-754 `Float16Array`、`Float32Array`、`Float64Array`、`Uint8ClampedArray`、`Int*`/`Uint*`/`BigInt64*`/`DataView`/`ArrayBuffer`/`SharedArrayBuffer`；
  - `bufferSummary` 包含 `type`/`class`、`length`、`byteLength`、`sha256`、按元素类型解码的前 32 数值 **`head`**、**`stats: {min, max, nonZero, scanned}`**、`truncated`、`headHex`（前 256B）以及去重落盘引用 **`full_ref: "blobs/<sha256_16>_<len>.bin"`**。
- **60+ 宿主值对象全量展开 & 集合快照**：
  - 覆盖 Canvas（`ImageData` 含 `width`/`height`/`colorSpace`/`pixelFormat` 且**自动提取底层 `data` 的 `bufferSummary` 与 `full_ref`**，`ImageBitmap`，12 字段 `TextMetrics`）、WebGPU（`GPUAdapter`、`GPUAdapterInfo`、全部 31 项 `GPUSupportedLimits`）、WebAudio（`AudioBuffer`、`AudioDestinationNode`、`AudioParam`、`AnalyserNode`、`DynamicsCompressorNode`）、WebRTC/Media/Devices/Crypto（`CryptoKey`/`CryptoKeyPair`）/Storage（`IDBKeyRange`/`FileSystem*Handle`）/Performance（`PerformanceEntry*`/`PerformanceTiming`）/CSSOM（`CSS*Rule`）及细粒度事件（`MouseEvent`/`PointerEvent`/`KeyboardEvent`/`WheelEvent`/`StorageEvent`/`SecurityPolicyViolationEvent`/`CustomEvent`/`MessageEvent`/`ErrorEvent`/`CloseEvent`）；
  - 集合/迭代器自动带 `entriesSnapshot`（含 `DOMRectList`、`RTCStatsReport`、`FormData`、`NodeList`、`DOMTokenList`、`FontFaceSet`、`GPUSupportedFeatures` 等）。
- **Error / DOMException 完整形态 & Promise 全生命周期**：
  - 同步异常附带 **`exception_detail: {name, message, code}`**；Promise reject 附带 **`rejected_reason: {name, message, code}`**；
  - `WatchPromise` 覆盖方法（`call`）与 Promise-returning 属性（`get`），通过 **`call_seq` + `promise_id`** 双向关联 `call` 与 `promise_settle`。

> **重要结构差异提醒**：
> - 主 DOM 日志在根目录 **`run.jsonl`**（不是 `domtrace/*.jsonl`）。
> - 反射面记录（`type: "reflect"`）、异常抛出（`type: "exception_throw"`，含被 `try/catch` 吞掉的异常）与动态求值记录（`type: "eval_call"`）均落在 **`jscall/trace_jscall_process_<pid>.jsonl`**，动态脚本源码落在 **`jscall/eval_*.js`**。
> - HTTP 索引位于 **`http_packet/index.jsonl`**，通过 `get_http_flows` / `get_request_detail` 直接获得执行 Realm（`realm_kind` / `execution_realm_id`）、创建者 Realm（`creator_realm_kind`）、`origin_pid`、`origin_call_id` 与自动解压正文。

---

## 二、采集策略：档位选择、`preload_script` 与 `extra_env` 调优

### 1. 常用启动方式
- **强风控 / Turnstile / WebGPU / 首次全量基线采集（推荐）**：
  ```json
  {
    "url": "https://target.example/",
    "trace_profile": "full",
    "headless": false
  }
  ```
  - `headless: false`（**默认**）：不传 `--headless`，开启真实硬件 GPU，且 **`navigator.webdriver === false`**；支持多 Agent 并发共用同一 HTTP MCP（按 `Mcp-Session-Id` 自动绑定各自会话，互不串台）。
  - `headless: true`（仅特殊无头/CI 场景显式指定）：后台静默运行（附加 `--headless --disable-gpu`）；未传 `url` 时默认打开 `about:blank` 避免 `chrome://newtab` 噪声。
- **主动触发降级/交互分支采证（`v0.5.0`）**：
  - 先 `browser_start(trace_profile="full", headless=false)`（不传 `url` 停在 `about:blank`），再调用 `browser_navigate(url="https://target.example/", preload_script="...")`，通过 CDP `Page.addScriptToEvaluateOnNewDocument` 在页面任何脚本执行前注入受控宿主替换脚本（如降级 Canvas/TextMetrics/GPU），主动触发低信任/交互分支并采集决策路径（**`preload_script` 仅用于采证，严禁用于交付**）。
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
| `MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT` | `"320"` | 单函数非顶层调用前 320 次保留完整明细，之后折叠为 `call_aggregate`（顶层根调用永不折叠，子副作用穿透继承祖先 `call_id` 零丢失）。需要深看高频函数传 `"5000"`，关闭折叠传 `"0"`。 |
| `MOZ_DOM_JSCALL_MAX_RECORDS` | `"2000000"` | 单进程 `jscall` 明细熔断条数，设为 `"0"` 不限制。 |
| `MOZ_DOM_JSCALL_MAX_FILE_BYTES` | `"536870912"` | 单进程 `jscall` 文件大小上限（默认 512MB）。 |
| `MOZ_DOM_TRACE_MAX_VALUE_BYTES` | `"16384"` | `run.jsonl` 单值截断上限（合法 UTF-8 码点边界截断，支持调大至 `16777216`）。 |
| `MOZ_DOM_TRACE_BLOB_MAX_BYTES` | `"4194304"` | 单次二进制缓冲区落盘至 `blobs/` 的最大字节数（默认 4MB，单进程累计预算 256MB，设 `"0"` 可关闭 blob 落盘）。 |
| `MOZ_DOM_HTTP_PACKET_CAPTURE_URL` | `""`（全采） | 仅捕获匹配 URL 子串的 HTTP 报文体，降低磁盘占用。 |
| `MOZ_DOM_TRACE_GATE` | `""` | 指定闸门文件路径，配合 `set_trace_config(gate="open"|"close")` 在运行期动态开关录制。 |
| `MOZ_DOM_TRACE_SELFTEST` | `"0"` | 设为 `"1"` 实时输出 `instrumented_interfaces.json`。 |

### 3. 等待与优雅停止
- 不要盲目 `sleep`：用 `wait_for(condition={"total_flow_count": 5, "trace_idle_ms": 2000}, match_mode="all", timeout_ms=20000)` 等待流量与日志稳定（亦支持 `new_flow_count` 统计相对增量）。
- 采样结束调用 `browser_stop()`（发送 `SIGTERM` 触发内核 `atexit` 冲刷全部挂起槽位与 `call_aggregate` 桶）。

---

## 三、`v0.5.0` 32 工具小输出优先取证范式

严格遵循：**`get_summary` → 高阶聚合/专查（`get_api_footprint` / `list_scripts` / `get_exceptions` / `get_messages` / `get_http_flows` / `get_canvas_sequences` / `get_decision_probe`）→ 单条钻取（`get_call_detail` / `get_request_detail` / `get_script_source` / `get_blob` / `get_records`）**。

### 1. 全局概览与资产盘点
- **`get_summary(log="all")`**
  - 一次拿到全通道行数/字节、`invalid_lines`、`pid_set`、`http_packet` 汇总、检测到的全部 **`realms`**（`window`/`iframe`/`worker`/`about_blank`）以及 **`worker_instances`**（含独立 `worker_instance_id`、`creator_realm_id`、`status: initialized|terminated_before_init|initialized_and_terminated` 与 `blob_source`）。
- **`get_api_footprint(pid?, context_id?, realm_kind?, url_contains?, include_workers_of?, include_samples?, limit_per_realm=200, cursor?)`**
  - 服务端流式聚合唯一 `(interface, member, type)` 调用面（含失败调用 `attempts`/`succeeded`/`failed`/`sample_exception`）；
  - 传 **`include_workers_of="<pid>:<context_id>"`**（或 `"auto"`）可将创建者名下全部 Worker 的宿主读取合并到同一视图，并标明 `realm_kind` 与独立 `worker_instance_id`；
  - 严格分页输出 `total_unique`、`returned`、`truncated` 与 **`next_cursor`**。
- **`list_scripts(kind?, url_contains?, pid?, realm_kind?)`** + **`get_script_source(sha256|func_id|url_contains, byte_range:[start,end] | around_col:{line,col,radius} | line_range:[a,b], trim_leading_whitespace?)`**
  - `list_scripts` 提供 **`1 → N` 源码到实例级溯源**（串联解压后 HTTP SHA256、HTML 内联 `<script>` SHA256、Blob Worker 创建来源与各 PID `dict.jsonl`），并回显 `padding_bytes`/`max_line_len`/`func_id_range`；未归属项显式标 `provenance_status: "unknown"` 及 `unknown_reason`。
  - 对 600KB+ 单行压缩/混淆脚本直接用 `byte_range` 或 `around_col` 一次取回精确上下文。
- **`snapshot_scripts(out_dir?, include_evals?, trim_eval_padding?)`** & **`diff_sessions(session_a, session_b, url_contains?)`**
  - 一键导出当轮脚本/解压 HTML/去空白 eval/Wasm 与 `manifest.json`，或跨会话做归一化 URL 脚本版本 diff。

### 2. 请求链、跨 Realm 通信与调用树因果定位
- **`get_http_flows(filters?, mode="compact"|"full", fields?, where?, limit?)`** & **`get_request_detail(request_key, body="text"|"base64"|"none"|"save", save_to?, fields?)`**
  - `get_http_flows` 精确分离 **执行 Realm**（`realm_kind`、`execution_context_id`、`execution_realm_id`、`realm_resolution`）与 **创建者 Realm**（`creator_realm_kind`、`creator_context_url`），Worker 发起的请求不再误标为 iframe；
  - `get_request_detail` 用单选 `body` 消除重复内联，大响应体用 `body="save"` 直写磁盘返回路径与 SHA256。
- **`get_messages(pid?, time_range?, include_failed=true, limit?)`**
  - 严格通道兼容匹配（`Worker ↔ WorkerGlobalScope`、`Window ↔ Window`、`MessagePort`、`BroadcastChannel`）+ `target_origin` 校验 + 按 `eventId` 归并多 listener 投递（`listener_count`、`listener_realm`）；
  - 抛错 `postMessage` 隔离到 **`failed_attempts`**（不计入 `total_sends`）；成功配对附带 **`sender_call_id`**、**`receiver_call_id`**、**`receiver_task_id`** 与 **`payload_type`**。
- **`get_roots` / `get_root_causes`** & **`get_call_tree(roots_only?, focus?, root_call_id?, ...)`** & **`get_call_detail(pid, call_id, direction="children"|"ancestors"|"both", max_ancestors=20, source_context_lines=10)`**
  - `get_root_causes` 推断 root 调用调度来源 `scheduled_by`（`timeout`/`interval`/`event`/`microtask`/`raf`/`script`）；
  - **`get_call_detail(direction="ancestors"|"both")`** 支持**分支前回溯**：给定 `postMessage` 或任意 `origin_call_id`，沿调用栈向上返回最近 K 个 `Scripted fun_call` 祖先的 `func_id`、源码位置与 `args_preview`。
- **`get_decision_probe(target_seq?, member="postMessage", text?, pid?, window_size=80, include_workers=true)`**
  - 给定决策 `seq` 或匹配关键字（如 `text="interactiveBegin"`），直接输出调用前 N 条同 Realm 及其名下 Worker 的宿主读取摘要（含 `value`/`value_type`/`args`/`arg_types`/`bufferSummary`/`rejected_reason`/`exception_detail`）。
- **`get_exceptions(pid?, caught?, uncaught?, message_contains?, script_url?, dedupe=true)`**
  - 按签名去重列出全部 `exception_throw`（含被 `try/catch` 吞掉的探测异常）。

### 3. 二进制样本、渲染/音频序列与全通道真值查询
- **`get_blob(full_ref, format="summary"|"typed"|"hex"|"base64", dtype="uint8"|"uint8clamped"|"float16"|"float32"|"float64"|"int8"|"int16"|"uint16"|"int32"|"uint32"|"bigint64"|"biguint64", offset=0, limit=256)`**
  - 按 `bufferSummary.full_ref`（如 `blobs/ef09a67aa97e4908_9216.bin`）无损解码 Canvas 像素（`uint8clamped`/`float16`）、Audio 样本（`float32`）、Crypto 摘要（`hex`）或 WebGL `readPixels` / OPFS 原地缓冲区完整数据，**彻底告别手工重放取值**。
- **`get_canvas_sequences(kind="all"|"canvas2d"|"webgl"|"webaudio", pid?, draw_sequence_id?, include_ops=false, limit=50)`**
  - 按上下文 `object_id` 将 Canvas 2D（`getImageData`/`toDataURL`/`toBlob`）、WebGL/WebGL2（`readPixels`）与 WebAudio（`startRendering`/`getChannelData`/`copyFromChannel`/`getFloatFrequencyData`/`getByteTimeDomainData`）切分为确定性 `draw_sequence_id` 序列，传入 `draw_sequence_id` 一键拉取完整指令序列与 `bufferSummary`/`argBuffers`。
- **`get_records(log, mode="compact"|"raw"|"aggregate"|"timeline", filters?, group_by?, where?, fields?, max_bytes_per_field?, cursor?, limit?)`**
  - `mode="compact"` 保留 `< 512B` 小对象（如 `DOMRect` 8 字段、`TextMetrics`、`Error`）不截断；写入 `code.js` 前需完整大对象/完整调用栈时传 `mode="raw"`；
  - `domtrace` 自动附带 **`object_lineage`**（通用对象血缘：`CSSStyleDeclaration.get fontFamily` 直接带 `target_element_id`，`FontFace.load` 的 `promise_settle` 直接带 `FontFace.constructor` 字体名参数，`MediaQueryList.get matches` 直接带 `matchMedia` 查询串）、**`context_state`**（`measureText`/`fillText` 时的 `font`/`fillStyle`/`textBaseline` 等）、**`draw_sequence_id`** 与规范化的 **`resolved_value`** / **`rejected_reason`**；
  - `mode="aggregate"` 与 `where`/`fields` 共享严格 JSON 点路径规范化器（如 `group_by: ["value.event"]`），明确区分值、`null`、`<invalid_json>` 与 `<missing>`；
  - `mode="timeline"` 输出 `cookie`（融合 `http_packet` `Set-Cookie`/`Cookie`）或 `storage` 有序时间线。
- **`get_websocket_handshakes` / `get_websocket_frames` / `get_wasm`**
  - 分别查询 WebSocket 握手/帧（配 `jscall` `type: ["ws_bind"]` 定位发起点）与 Wasm 模块/元数据/跨界调用/指令。

---

## 四、超大离线目录检索（`search / range / get`）

如果需要在离线分析阶段直接检索本地 `trace_root` 中的超大 `.jsonl`（例如跨字段正则扫描），禁止全量打开整个文件，应使用三段式检索（`scripts/trace_query.py`）：
1. **`search`**：按关键字/接口名/seq/call_id 定位候选 `file:line`；
2. **`range`**：围绕 `seq` 或 `call_id` 读取连续小窗口上下文；
3. **`get`**：按 `file:line + json_path` 精确复取原始字段真值用于补环境。
