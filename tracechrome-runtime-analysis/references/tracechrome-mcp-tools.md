# TraceChrome MCP 与全通道日志取证手册（`v0.8.0` · 36 工具）

本文档指导 Agent 如何通过 **TraceChrome MCP（`v0.8.0`，36 个工具）** 采集并精准查询真实 Chromium `149.0.7796.0`（macOS arm64）内核级跟踪证据，彻底替代传统手工抓包与外挂浏览器重放方式。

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
├── algo/
│   └── trace_algo_process_<pid>.jsonl        # v0.8.0 算法纯算通道（与 run.jsonl/wasm 共用全局单调 seq）：algo_op（位运算/算术/BigInt/Math.imul 带 lhs/rhs/res 及 hex）、algo_table（S-Box GetKeyedProperty/SetKeyedProperty）、vm_dispatch（SwitchOnSmiNoFeedback）、algo_anchor（JSON/URI/String/TypedArray/DataView）、net_sink（发包全局 seq 锚点）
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
- **8 档 `trace_profile`**：
  - `minimal`：仅 DOM `get`/`set`
  - `dom`：DOM + event + storage + cookie
  - `jscall`：`dom` + JS 调用树 + 字典 + 源码落盘
  - `jscall-opcode`：`jscall` + V8 逐条字节码（自动关 JIT；体积巨大，务必配合 `extra_env.MOZ_DOM_JSCALL_OPCODE_URL` 限定脚本）
  - `wasm`：`jscall` + Wasm dump/insn/calls
  - `network`：`jscall` + URLLoader 原始报文（16MB 自动解压 + `requestKind` 来源分类）+ WebSocket
  - `full`（**默认**）：除逐字节码外的**全部通道** + `JSON.stringify`/`parse`/`encodeURIComponent` 编解码锚点 + Wasm 线性内存前后快照（256B）+ `entropy` + `exception_throw` + `reflect`/`intl` + 全量 `MOZ_DOM_TRACE_UNFILTER` 豁免
  - `algo`（`v0.8.0` 纯算档）：`full` 全部通道 + V8 Ignition 带操作数值运算符（`BitwiseXor`/`And`/`Or`/`Shift`/`Add`/`Sub`/`Mul`/`Mod`/`BigInt`/`Math.imul`）+ S-Box 查表（`GetKeyedProperty`/`SetKeyedProperty`）+ VM 分发标记（`SwitchOnSmiNoFeedback`）+ 编解码/缓冲区锚点 + **自动注入 `--js-flags=--no-sparkplug --no-maglev --no-turbofan` 防 JIT 逃逸**（可配合 `MOZ_DOM_ALGO_URL` 仅追踪目标脚本）

### 2. 关键 `extra_env` 调优参数（仅在 `browser_start` 启动期生效）
| 变量名 | 默认值 | 什么时候需要调整 |
|---|---|---|
| `MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT` | `"320"` | 单函数非顶层调用前 320 次保留完整明细，之后折叠为 `call_aggregate`（顶层根调用永不折叠，子副作用穿透继承祖先 `call_id` 零丢失）。需要深看高频函数传 `"5000"`，关闭折叠传 `"0"`。 |
| `MOZ_DOM_JSCALL_MAX_RECORDS` | `"2000000"` | 单进程 `jscall` 明细熔断条数，设为 `"0"` 不限制。 |
| `MOZ_DOM_JSCALL_MAX_FILE_BYTES` | `"536870912"` | 单进程 `jscall` 文件大小上限（默认 512MB）。 |
| `MOZ_DOM_TRACE_MAX_VALUE_BYTES` | `"16384"` | `run.jsonl` 单值截断上限（合法 UTF-8 码点边界截断，支持调大至 `16777216`）。 |
| `MOZ_DOM_TRACE_BLOB_MAX_BYTES` | `"4194304"` | 单次二进制缓冲区落盘至 `blobs/` 的最大字节数（默认 4MB，单进程累计预算 256MB，设 `"0"` 可关闭 blob 落盘）。 |
| `MOZ_DOM_JSCALL_ASYNC` | `"1"`（默认开） | `v0.6.0` 双缓冲后台线程异步落盘 `jscall` `.jsonl`/`.bin` 并在 `atexit` 全量刷盘（彻底消除 `FUNC_DETAIL_LIMIT=0` 阻塞主线程 rAF/定时器，设 `"0"` 退回同步直写）。 |
| `MOZ_DOM_JSCALL_SAMPLE_EVERY` | `"1"`（不抽样） | `v0.6.0` 抽样步长 `N`：非顶层函数每 `N` 次调用记录 1 条明细，其余折叠入 `call_aggregate`（配合 `FUNC_DETAIL_LIMIT=0` 可兼顾全周期覆盖与低开销）。 |
| `MOZ_DOM_JSCALL_QUEUE_MAX_BYTES` | `"33554432"`（32MB） | `v0.6.0` 异步写队列高水位自动降级阈值：超限时自动将热循环非顶层调用降级至 `call_aggregate` 并写入 `jscall_degraded` 事件（`get_summary` 暴露 `degraded: true`）。 |
| `MOZ_DOM_TRACE_STACK_DEPTH` | `"16"`（0..64） | `v0.6.0` DOM 记录 `stack` 最大捕获帧数，设为 `"6"` 或 `"0"` 可大幅压缩高负载站点 `run.jsonl` 体积。 |
| `MOZ_DOM_HTTP_PACKET_CAPTURE_URL` | `""`（全采） | 仅捕获匹配 URL 子串的 HTTP 报文体，降低磁盘占用。 |
| `MOZ_DOM_TRACE_GATE` | `""` | 指定闸门文件路径，配合 `set_trace_config(gate="open"|"close")` 在运行期动态开关录制。 |
| `MOZ_DOM_TRACE_SELFTEST` | `"0"` | 设为 `"1"` 实时输出 `instrumented_interfaces.json`。 |

### 3. 等待与优雅停止
- 不要盲目 `sleep`：用 `wait_for(condition={"total_flow_count": 5, "trace_idle_ms": 2000}, match_mode="all", timeout_ms=20000)` 等待流量与日志稳定（亦支持 `new_flow_count` 统计相对增量）。
- 采样结束调用 `browser_stop(include_files=false, max_files=25)`（发送 `SIGTERM` 触发内核 `atexit` 冲刷全部异步挂起队列、槽位与 `call_aggregate` 桶；固定预算返回 `action_completed: true`、`total_files`、`total_bytes` 与 `by_category`，大目录绝不溢出）。

---

## 三、`v0.8.0` 36 工具小输出优先取证范式

严格遵循：**`get_summary` → 高阶聚合/专查（`slice_algo_trace` / `get_api_footprint` / `get_object_detail` / `list_scripts` / `search_all` / `get_exceptions` / `get_messages` / `get_http_flows` / `get_canvas_sequences` / `get_decision_probe`）→ 单条钻取（`get_call_detail` / `get_calls_by_func` / `get_request_detail` / `get_script_source` / `get_blob` / `get_records`）**。

### 1. 全局概览与资产盘点
- **`get_summary(log="all")`**
  - 流式 O(1) 内存扫描 + v2 侧车缓存（`_mcp_summary_cache.json`，重复查询 `<5ms`，`>16MB` `.bin` O(1) stat 推算槽数），返回全通道行数/字节、`entropy` 的 **`source_histogram`**、`degraded` 降级状态、`http_packet` 汇总、全部 **`realms`** 以及 **`worker_instances`**。
- **`get_api_footprint(pid?, context_id?, realm_kind?, url_contains?, include_workers_of?, include_samples?, limit_per_realm=200, cursor?)`**
  - 服务端流式聚合唯一 `(interface, member, type)` 调用面（含 `include_workers_of` 合并 Worker 与 `next_cursor` 真分页）。
- **`get_object_detail(object_id?, interface?, pid?, limit=50)`**（`v0.7.0` 新增）
  - 面向已停止会话的离线宿主对象详情查询：汇聚 `created_by`、`owner`、访问成员、`reflect` 反射观测证据（`getPrototypeOf`/`getOwnPropertyDescriptor`/`ownKeys`/`instanceof`/`toString`）与 `instrumented_interfaces.json` WebIDL 声明成员，并以显式 `coverage` 字段标注哪些面已采集、哪些为 `not_collected`。
- **`list_scripts(kind?, url_contains?, parent_document_url?, context_id?, trigger_func_id?, pid?, realm_kind?)`** + **`get_script_source(sha256|func_id|url_contains, byte_range | around_col | line_range, trim_leading_whitespace?)`**
  - `list_scripts` 提供 `1 → N` 源码溯源并支持按 `parent_document_url`/`context_id`/`trigger_func_id` 精确过滤；大单行脚本直接用 `byte_range` / `around_col`。
- **`search_all(query, regex=false, case_insensitive=false, logs?, pid?, since_seq?, until_seq?, limit=50, export_path?)`**（`v0.6.0` 新增）
  - 跨全部 7 类 JSONL 日志流式 O(1) 内存全文/正则检索，支持按 `export_path` 一键导出多达 50,000 条命中记录为 JSONL。
- **`snapshot_scripts` & `diff_sessions`**

### 2. 请求链、跨 Realm 通信与调用树因果定位
- **`get_http_flows(filters?: {url_contains, url_regex, method, status, origin_call_id}, mode="compact"|"full", fields?, where?, limit?)`** & **`get_request_detail(request_key, body="text"|"base64"|"none"|"save", request_body="text"|"base64"|"none"|"save", request_body_max_bytes?, save_to?, save_request_to?, fields?)`**
  - `get_http_flows` 透传内核 `request_kind`（`navigation`/`fetch_or_xhr`/`script`/`browser_or_background` 等）与 `correlation_confidence`/`correlation_missing_reason`，支持 `url_regex` 与执行/创建者 Realm 分离；
  - `get_request_detail` 对 POST 请求体提供独立 `request_body` 模式与 UTF-8 码点安全切片，始终返回 `post_text_truncated`/`post_returned_bytes`/`post_total_bytes`/`post_sha256`（大载荷可用 `request_body="save"` 完整落盘），并对高熵响应标注 `encrypted_body: true`。
- **`get_messages(pid?, channel?, direction?, data_event?, since_seq?, until_seq?, time_range?, include_payload=false, max_preview_bytes=140, include_failed=true, limit?)`**
  - 严格通道+Origin 匹配与 `eventId` 去重，支持按 `data_event`/`channel`/`direction`/`since_seq`..`until_seq` 精确筛选及 `include_payload=true` 取完整消息载荷。
- **`get_roots` / `get_root_causes`** & **`get_call_tree`** & **`get_call_detail(pid, call_id, direction?, ancestors?, max_ancestors=20, include_exceptions=true, source_context_lines=5)`** & **`get_calls_by_func(func_id, pid?, min_duration_us?, since_seq?, until_seq?, exception_only?, limit=100)`**（`v0.6.0` 新增）
  - `get_call_detail` 支持 `ancestors: N` 简写一键向上回溯调用栈并自动挂载该调用内抛出的 `exception_throw`；
  - `get_calls_by_func` 按 `func_id` 流式列出该函数的全部调用与 `call_aggregate`（含 Promise `.then()` 回调的 `async_origin_call_id`/`async_call_seq`/`async_promise_id`）。
- **`get_decision_probe(target_seq?, member="postMessage", text?, args_path?, args_equals?, pid?, window_size=80, after_window_size=0, exclude?, detail="summary"|"full", include_workers=true)`**
  - 默认 `detail="summary"`（按 `interface.member` 聚合，永不溢出 256KB）；支持 `args_path`+`args_equals`（如 `"0.event"="interactiveBegin"`）、`exclude` 排除噪声 API 及 `after_window_size` 查决策后调用。
- **`get_exceptions`**

### 3. 二进制样本、渲染/音频序列与全通道真值查询
- **`get_blob(full_ref?, list=false, min_nonzero?, verify_sha256?, format="summary"|"typed"|"hex"|"base64", dtype?, offset=0, limit=256)`**
  - 省略 `full_ref` 或传 `list=true` 可枚举全部 `blobs/*.bin`（支持 `min_nonzero` 过滤非空样本）；传 `verify_sha256` 可服务端校验哈希。
- **`get_canvas_sequences(kind="all"|"canvas2d"|"webgl"|"webaudio", pid?, draw_sequence_id?, include_ops=false, limit=50)`**（分离真实 `canvas_object_id`/`canvas_class` 与 `context_object_id`，跨 2D/OffscreenCanvas/WebGL 解析画布宿主，WebAudio 使用 `owner_object_id`）
- **`get_records(log, mode="compact"|"raw"|"aggregate"|"timeline", since_seq?, until_seq?, filters?, group_by?, where?, fields?, exclude_fields?, max_bytes_per_field?, cursor?, limit?)`**
  - 全流式扫描 + `_mcp_seq_index.json` 字节偏移索引 + 稀疏过滤游标推进（返回 `scanned_lines`/`scan_limited`/`cursor_advanced`，空命中不原地停滞）；
  - `filters` 支持 `interface` 通配符（如 `"GPU*"`）、`interfaces`、`exclude_interfaces`、`members`、`since_seq`/`until_seq`、`worker_instance_id`、`exception_name`、`stack_func`、`stack_col_gte`/`stack_col_lte`；
  - 支持 `exclude_fields`（如 `["stack","thisObj"]`）、`where.*.contains` 对对象值自动序列化匹配、以及 `max_bytes_per_field: 0` 在 `compact` 模式下也不截断值；
  - `promise_settle` 携带 `registered_by_call_id`/`registered_at_seq`/`register_stack`，配套 `.then()` 回调在 `jscall` 携带 `async_origin_call_id`/`async_promise_id`。
- **`slice_algo_trace(sink_seq_id?, request_key?, sink_type="any", url_contains?, pid?, window=5000, since_seq?, until_seq?, mode="anchors"|"ops_and_io"|"wasm_io"|"all", filter_vm_noise=true, op_filter?, func_id?, call_id?, limit=200, cursor?)`**（`v0.8.0` 新增）
  - **推荐两步纯算工作流**：① 先按目标发包 `request_key` 调 `mode="anchors"`，在统一 `seq` 时间轴上拿到 `JSON.stringify → TextEncoder → TypedArray/DataView → wasm_call → encodeURIComponent → btoa → net_sink` 的精确起止 `seq`；② 再对目标 `since_seq..until_seq` 调 `mode="ops_and_io"`（`filter_vm_noise=true` 自动折叠 VM 分发噪声）拉取带操作数真值的位运算、`Math.imul`、BigInt 与 S-Box 查表，或 `mode="wasm_io"` 查看 Wasm 导出函数入参/出参线性内存前后快照与字节 diff。
- **`get_websocket_handshakes` / `get_websocket_frames` / `get_wasm`**

---

## 四、超大离线目录检索（`scripts/trace_query.py`）

离线直接检索 GB 级 `trace_root` 时使用 `scripts/trace_query.py`（全流式 O(1) 内存）：
1. **`index` / `search` / `range` / `get`**：HTTP 索引过滤、跨分区正则检索、行窗口与 JSON 路径精确取值；
2. **`decision-probe`**（`v0.6.0` 新增）：离线按 `--member/--text/--target-seq/--exclude/--after` 汇总决策前后宿主读取；
3. **`canvas-sequences`**（`v0.6.0` 新增）：离线按 `canvas2d/webgl/webaudio` 切分读回操作序列。
