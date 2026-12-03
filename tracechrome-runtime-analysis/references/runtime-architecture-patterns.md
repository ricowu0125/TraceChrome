# Web 客户端运行时与安全机制架构速查表（去历史值偏置版）

> **核心原则（第一性原理）**：
> 本文面向 Web 安全研究与运行时技术分析，**不提供**任何历史字段值、历史 UA/WebGL 参数表、历史 payload 长度或单站旧版协议写法。所有进入 `code.js` / `test.py` 的值与请求面**必须**来自当前 TraceChrome 实采证据（`http_packet` → `origin_pid` / `origin_call_id` → `get_call_tree` / `get_call_detail` → `domtrace` / `cookie` / `storage` / `entropy` / `exception_throw`）。
> 本文仅用于在通用闭环中**快速避开 6 类经典运行时架构盲区**（多进程 iframe 隔离、多层验证口径、同轮绑定、传输层一致性等），默认按需速览即可。

---

## 一、多段 WAF 挑战 + 嵌套跨域 iframe
典型形态：Cloudflare 5s / Turnstile、DataDome interstitial / captcha 等。

- **采集配置**：必须使用 `browser_start(trace_profile="full", headless=false)` 保留 Apple Metal 硬件 GPU 与 `navigator.webdriver === false`；配合 `wait_for(condition={"total_flow_count": 8, "trace_idle_ms": 3000})` 与 `browser_stop()` 确保全链落盘。若浏览器自动通过而 Node 稳定进入交互分支，可用 `browser_navigate(url=..., preload_script="...")` 注入受控降级脚本主动采集交互分支，并用 `get_decision_probe` + `get_call_detail(direction="ancestors")` 定位真实决策读取面与决策函数。
- **Site Isolation 多 PID 与共享 PID Worker 盲区**：主挑战页、嵌套验证 iframe 与 Blob Worker 可能分属不同 PID 或共享同一 PID。先看 `get_summary()` 的 `realms` 与 `worker_instances`（含 `worker_instance_id`、`creator_realm_id`、`terminated_before_init`），查 API 调用面时用 `get_api_footprint(include_workers_of="<pid>:<context_id>")` 将创建者及其全部 Worker 读取合并排查，查跨 Realm 通信用 `get_messages()`（严格通道匹配 + `failed_attempts` 隔离），查 HTTP 流注意区分执行 Realm 与 `creator_realm_kind`。
- **热循环防爆**：高度混淆的挑战 VM 极易产生百万级循环。首轮保持默认 `MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT="320"`（顶层根调用永不折叠、内部 DOM/HTTP/异常副作用零丢失）；仅当 `call_aggregate` 指向特定关键函数需深看时，复采设 `"5000"`，避免轻易设 `"0"` 触发 512MB 熔断。
- **压缩与空白混淆**：遇到 `Content-Encoding: zstd`（`get_request_detail` 自动解压 `gzip`/`br`/`deflate`，不自动解 `zstd`）时用 Python `zstandard` 解压 `http_packet/bodies/` 原始文件，切勿误判为密文；读超长空格填充脚本用 `get_script_source(..., trim_leading_whitespace=true)`。
- **多层验收口径**：拿到内部 token 或 `cf_clearance` / `datadome` cookie **都不等于业务通过**；必须使用同 UA、同代理/出口 IP、同 TLS/HTTP2 指纹回打原业务 URL 返回真实业务内容。

---

## 二、两段式 Cookie / 动态脚本注入 WAF
典型形态：瑞数 RS6、Akamai BMP/CSC、Kasada、Reese84、F5 Shape 等。

- **双阶段状态机**：首包（常见 412 / 403 / 202）返回当轮动态 `<meta>` / `<script>` / `eval` 载荷，执行后写入动态 Cookie 或风控 Header 并触发重载或二次请求。
- **当轮新鲜度硬约束**：首包 HTML、动态外链脚本、`<meta content>`、seed 与下发 Cookie 强绑定同一轮会话；**严禁复用历史 trace 中的 Cookie、脚本或 payload**。
- **关键宿主观测面**：重点通过 `get_records(log="domtrace", mode="raw")` 与 `get_records(log="jscall", filters={"type": ["eval_call", "exception_throw"]}, mode="raw")` 核对 `document.scripts`、`meta` 读取、动态 `eval`、Worker 通信、`localStorage`/`cookie` 写入与被 `try/catch` 吞掉的探测异常。
- **不要对不透明密文做逐字节拟合**：遇到二进制 body 或长数组（如 `sensor_data` / `/tl` payload），严禁逐字节猜测或进入 VMP/opcode 插装；遵守 `references/workflow-payload-evidence-gate.md`，只通过外部宿主 API 读取面与完整请求面 diff 推进。

---

## 三、请求签名与设备指纹 SDK
典型形态：各类 `a_bogus` / `msToken` / `h5st` / `bx-ua` / `x-s` / 设备指纹上报 SDK 等。

- **先查前置初始化握手**：很多签名依赖前置算法下发、临时 token、Cookie 或 `localStorage` 种子；先用 `get_http_flows` 拉全同会话前置请求与 `storage`/`cookie` 变更，不要孤立扣单个签名函数。
- **以请求发起点逆推**：直接由目标 API 的 `origin_pid` + `origin_call_id` 调 `get_call_detail` / `get_call_tree` 找到真实签名入口与入参，再结合 `assets/rtproxy.js` 的 `proxylog.jsonl` 暴露缺失宿主对象。
- **防篡改自检与指纹真值直取**：重点留意 `Function.prototype.toString`（必须用 `rtproxy.js` 的 WeakMap 版 `fun_to_native`）、`Object.getOwnPropertyDescriptor`、原型链 `instanceof`、`Error.stack` 与异常文案（直接看 `exception_detail`/`rejected_reason` 的 `{name, message, code}`）、`typeof document.all`、`CSSStyleDeclaration`（`object_lineage.target_element_id`）、`measureText`（`context_state`）以及 Canvas/WebGL/WebAudio/Crypto 完整样本（直接用 `get_blob` 与 `get_canvas_sequences` 取真值，无需手工重放）。

---

## 四、交互式验证码（滑块 / 点选 / 宫格 / 旋转 / 行为勾选）
典型形态：阿里云 v2/v3、腾讯 TCaptcha、字节 VerifyCenter、京东 JCap、FunCaptcha、reCAPTCHA 等。

- **同轮闭环与单次消费**：初始化 → 拉题面/图片 → 识别与行为 proof 构造 → 提交校验 → 凭证注入原业务接口，必须在同一会话内完成；失败轮的 challenge/token 不得跨轮拼装或重放。
- **行为 proof 建模边界**：若 trace 显示页面监听并采集了 `pointer*` / `mouse*` / `focus` 事件序列，必须构造符合真实冒泡顺序、相对 `timeStamp` 与当前 DOM 几何的独立轨迹（每轮随机化，不得死抄单次 trace 毫秒级点位），同时不把观测导致的卡顿拉长当作必需耗时。
- **Wasm 加密与图片识别**：若校验 body 经过 `.wasm` 模块加密，优先调用 `get_wasm(what="modules"|"calls")` 提取原生模块并在 Node `WebAssembly` 中直接复用；图片缺口/点选识别调用 `assets/captcha_vision_recognize.py`。
- **最终验收口径**：验证码提交接口返回 200 / `VerifyResult=true` 只是中间态；当验证码用于保护登录或业务接口时，必须将当轮新鲜凭证注入后续业务请求并确认业务放行。

---

## 五、登录态与状态型业务流
典型形态：多步登录、Ticket Guard、风控保护的发帖/下单/私信/查询接口。

- **会话与上下文唯一所有权**：由 `test.py` 统一维护 CookieJar、前置预热、CSRF/Ticket Header、UA 与代理出口；不得把某个账号/Cookie 绑定的动态 token 套给另一会话。
- **完整请求面 diff 优先**：业务接口返回风控拦截或参数异常时，先逐项比对 `test.py` 与 `get_request_detail` 的 URL、Query、全部 Headers、Cookie、Body、Content-Type 与前置请求顺序，未闭合请求面差异前不要盲补 DOM/BOM。

---

## 六、WebSocket / 长连接二进制协议
典型形态：IM、实时推送、外卖/商家端长连接与自研二进制帧协议。

- **TraceChrome 取证链路**：`get_websocket_handshakes` 核对建连 URL、Cookie、Origin、Sec-WebSocket-Protocol → `get_websocket_frames` 核对 `send`/`recv` 帧 opcode 与 `payload_b64` → 在 `jscall` 中按 `type: "ws_bind"` 关联创建连接与组包函数。
- **协议级注意点**：区分 WS 协议层 ping/pong 与业务层心跳/ACK/序列号；断线重连必须按真实链路刷新前置 token 并重新订阅，不得硬编码历史会话/消息 ID。
