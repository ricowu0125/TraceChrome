# Akamai 参考文档

本文用于识别和处理 Akamai Bot Manager、BMP、CSC 和 TLS 指纹相关链路。它是经验参考，不是固定套用方案；命中同类目标后，仍必须以当前目标的 `jscall` 定位证据和匹配当前目标的 `trace_root/` 真实证据为准。

## 目录

- 命中特征
- 常见链路
- 参数产出方式
- 常见环境面
- Node/rtproxy.js 异步采集器诊断
- 响应驱动 runtime 与传输状态
- trace_root/jscall 优先动作
- 本地落地建议
- 故障分层决策树
- 常见坑
- 验证重点
- 使用边界

## 命中特征

出现以下特征时，可优先按 Akamai 链路分析：

- Cookie 中出现 `_abck`、`bm_sz`、`ak_bmsc`、`bm_sv`、`bm_mi` 等 Akamai 相关字段
- `_abck` 某些版本常见 `~-1...` 或其它状态段，但该后缀是弱版本线索，不是成功判据；已有真实放行样本中 `_abck` 仍可能保留 `~-1`
- 页面加载随机路径脚本，路径看起来像无扩展名的混淆资源
- 运行链中出现 `bmak`、`get_telemetry`、`sensor_data`
- 浏览器侧可观察到 `sensor_data` 提交到 Akamai 脚本同路径或相邻路径
- HTTP `200` 也可能返回短 challenge HTML，或把原受保护 GET/POST 替换为包含 `sec-if-cpt-container`、`sec_body_wrap`、`sec_ct_wrap` 等标记的保护页
- 下游接口可能返回 HTTP `429` challenge JSON；不能只把 `403/456` 当 active challenge
- `bm_sc`、`bm_s`、`bm_so`、`bm_lso` 等可作为版本相关状态线索，但具体值和状态段不是跨站成功判据
- Python 标准 HTTP 客户端出现 HTTP/2 stream reset、连接超时、TLS 指纹不匹配，但浏览器正常

Akamai 不是单一形态。至少先区分三类：

```text
BMP / Bot Manager
= 常见 _abck + bm_sz + sensor_data 链路

CSC / Client-Side Challenge
= 更强 challenge 页面，常见 iframe / challenge 容器 / 保护页

混合 BMP + CSC
= 同一 challenge 页面同时执行 B telemetry 和 A completion；必须按请求角色、body schema 与 Content-Type 分类

TLS / HTTP2 指纹层
= JS 还没执行，请求在传输层已经被 reset、timeout 或策略拦截
```

## 常见链路

BMP 典型链路是：

```text
请求首页或受保护页面
→ 服务端下发 _abck / bm_sz
→ 页面加载 Akamai 混淆脚本
→ 脚本收集浏览器环境、指纹和行为状态
→ 生成 sensor_data
→ POST sensor_data 到 Akamai 校验端点
→ 服务端更新 _abck / 相关 Cookie
→ 带更新后的 Cookie 请求目标页面或接口
```

CSC 典型链路是：

```text
请求受保护入口
→ 返回 HTTP 200/403/456 的短 HTML challenge 页面
→ 页面加载二次 challenge 脚本
→ challenge 脚本验证环境、事件、iframe、storage 或行为
→ 成功后更新 Cookie，并重放原请求或继续请求
→ 再访问业务页面或业务接口
```

下游 HTTP 429 challenge JSON 是“当前状态仍未放行”的拒绝分支，不保证该响应本身包含或加载 challenge 脚本。遇到该分支应回溯 challenge entry、初始化/预热请求、protected replay 和 Cookie transition。

混合 BMP + CSC 按角色和阶段理解：

```text
challenge_entry
→ B_sensor：常见 sensor_data + text/plain，可能因 timer/竞争时序出现一次或多次
→ A_completion：常见 JSON body + application/json，负责推进 CSC 状态
→ protected_replay：按浏览器 continuation 证据决定是否重放受保护请求
→ post_release_telemetry：放行后的后台 telemetry，可能继续更新状态但未必是当前业务硬前置
→ protected_business：最终业务页面或 API
```

`B_sensor` 与 `A_completion` 是本文的分析角色标签，不是 Akamai 跨版本标准字段名。先按 URL、body schema、Content-Type、脚本来源和响应 Cookie transition 分类。总 Akamai POST 数不等于 `sensor_data` 次数，A completion body 也不能误当 B telemetry。

进入 challenge 前先保存原受保护请求快照，并根据浏览器 continuation、响应形态和抓包证据判断边缘是否已转发。只有证据表明浏览器会重放时才执行 protected replay；状态改变 POST 必须避免重复提交。发生重放时保留原 method、query、raw body 编码与参数顺序、multipart boundary、Content-Type、Referer、Origin 和必要 Header，不能默认改成 GET/reload。

分析阶段先保留完整浏览器观测序列。只有多轮 fresh 会话、相同业务结果和 Cookie transition 共同证明某个竞争时序 telemetry 或 post-release telemetry 不是当前硬前置时，最终实现才可缩减。

TLS 指纹层不属于 `code.js` 补环境问题。如果 Python 请求在未进入 JS 链路前就 reset、timeout 或被 HTTP/2 策略拦截，优先在 `test.py` 的客户端、TLS、HTTP/2、Header 顺序和 UA 层排查，不要把它误判为浏览器 JS 环境缺失。

注意：Akamai 相关响应头或 Cookie 可能出现在正常业务响应上。仅看到 `akamai-cache-status`、`x-edgeconnect-*`、`ak_bmsc`、`bm_sv`、`bm_mi`，不能直接判定是 Akamai 拦截；还要看响应层形态：

- HTTP `200` 且 `content-type=application/json`，body 是正常 GraphQL / REST operation 结构，无 challenge HTML 时，优先归为业务层或请求状态问题
- HTTP `200/403/456` 的短 HTML、保护页、challenge 容器，或 HTTP `429` 的 challenge JSON，优先归为 active Akamai / edge 门控候选
- 应用层 JSON 的业务错误码、空字段或下一步状态不是 Akamai 成功/失败信号；应回到业务请求体、同轮 session、必要 header/cookie 和前置页面状态排查，只有明确 edge/challenge 响应才归到 Akamai 门控
- 状态码不能单独决定 challenge 与否；必须结合响应 body、Cookie transition、原请求是否被替换和最终业务结果判断

## 参数产出方式

Akamai 场景里的目标通常不是业务函数直出，而是保护链路产出。

常见目标包括：

- `sensor_data`
- 更新后的 `_abck`
- `bm_sz` 派生状态
- challenge POST body 或同一轮多个 challenge XHR body
- challenge 后的最终 Cookie 组合
- 业务请求能否在当前 Cookie 下放行

如果页面存在 `window.bmak.get_telemetry()`，只能把它作为当前目标的候选入口，仍需用 `jscall` 定位并用匹配 `trace_root/` 确认：

- 当前目标是否真的调用它生成 `sensor_data`
- 它是否依赖当前 `_abck / bm_sz`
- 调用前是否需要事件、timer、iframe 或 storage 状态
- POST 目标、Header、Body 编码是否与浏览器一致
- 提交后 `_abck` 是否真实更新

如果 `sensor_data` 只在请求边界出现，不要强行寻找普通函数直出；应复现最小保护链，并在稳定入口中返回完整 POST body 或按序 request sequence。服务端 Cookie 更新只能由 `test.py` 接收响应并维护，不由 `code.js` 伪造。

CSC 场景中不要默认只有一个 challenge body。某些站点会在同一轮 challenge JS 中发起多条同路径 XHR，例如先发短 body，再发一到多条长 body；每条响应可能都是空 body、状态码 `200/201/202`，并通过版本相关 Cookie 逐步推进状态。采集和首次复现必须输出按角色标注的完整有序 request sequence；只能按 request_id/source anchor 去除采集层重复记录，不能按 body 相等去重，也不能只取最长 body。最终实现如需缩减，必须用多轮业务放行证明被省略请求不属于当前因果闭包。

## 常见环境面

Akamai 常见会触达这些环境面：

```text
navigator.userAgent / platform / language / languages / webdriver
navigator.plugins / mimeTypes / hardwareConcurrency / cookieEnabled
screen.width / height / availWidth / availHeight / colorDepth
window.innerWidth / innerHeight / outerWidth / outerHeight / devicePixelRatio
document.cookie / referrer / visibilityState / readyState
location.href / origin / pathname
localStorage / sessionStorage
performance.now / timing / getEntries
Date / Math.random / crypto
canvas 2d / toDataURL / getImageData / measureText
WebGL getParameter / getExtension / readPixels
AudioContext / OfflineAudioContext
MouseEvent / KeyboardEvent / TouchEvent / pointer events
setTimeout / setInterval / requestAnimationFrame
XMLHttpRequest / fetch / sendBeacon
```

这些值、行为、descriptor、prototype、`toString`、异常栈和事件顺序不能猜。命中新目标时，必须从当前 `jscall` 定位证据和匹配 `trace_root/` 的目标参数相关证据中取真实值。

默认先跑无 synthetic event、原生时间基线。没有主动 mouse/touch/pointer/keyboard 事件仍然放行，只能说明当前策略接受被动环境，不等于 Akamai 整体校验弱。只有目标 body、`jscall`、事件分区和多轮业务结果共同证明事件进入当前 proof/放行链路时，才补事件形态。默认不冻结 `Date/performance`，不把 trace 卡顿复制进 timer 或等待值。

## Node/rtproxy.js 异步采集器诊断

本地对象或方法存在不代表异步链会完成。Akamai 初始 collector 中任一 Promise 永久 pending、回调未投递或调度语义错误，都可能让后续 A/B 请求完全不出现。

先确认进程退出状态、`checkpoint_complete` 和 trace 尾部是否完整，再区分“目标链真实未继续”与“callback 在插桩前已编译导致观测缺口”。按 collector/API 记录：

```text
called -> returned_value/thenable -> resolved/rejected/timeout -> next_callback/request
```

以第一个没有完成预期 transition 的 collector 为 blocker；不要只看聚合 callback 数量。

首跑使用 `challenge-fast`，再按证据升级：

```text
CallbackRegister 无 CallbackEnter，且 trace 完整
= unresolved host Promise、缺少事件投递或错误调度候选

预期 callback 无 Register/Enter，且入口可能在插桩前已编译
= eager-compile 观测覆盖候选；只用于决定是否定点 callback-deep，不证明真实 runtime 未执行

CallbackEnter 无 CallbackExit
= 查 CallbackThrow、CallbackHelperThrow 和同 invocation 后续是否存在 Exit

callback 完成但无 request-call send/fetch
= 后续 collector、分支条件或请求组装仍阻塞

request-call 已出现 open/send/fetch
= 只证明本地 JS 到达请求逻辑边界，不证明真实网络已发送
```

使用 `promise_id`、`parent_promise_id`、`timer_id`、`callback_id`、注册/执行 site 和 script manifest 建链。`callback-chain` 只在已经看到注册但需要确认 enter/exit/throw 时使用；`callback-deep` 仅定点用于小入口且确认 eager compile 风险时使用，禁止对 Akamai 大 bundle、suspected/confirmed VMP 使用。

`worker-message` 只证明 Worker/Port 构造或消息边界，不能证明 Worker source 已执行。目标通过 Blob 创建 `Worker` / `SharedWorker` 时，必须保留 URL 到 Blob source 的 identity，执行该 source，并以 `callback-chain` 确认 `onconnect`、Promise、双端 `MessagePort` 和 source-originated `postMessage`/`close`。禁止预置 worker 返回对象、固定延时回填，或按 `sensor_data` / `JSON.stringify(...)` 明文字段填充 collector 输出。

rtproxy.js 不创建浏览器事件循环，不投递缺失事件，也不会让 pending Promise 自动 settle。只有本地阻塞、目标链因果位置和匹配 `TraceChrome trace` 真值共同确认后，才在 `code.js` 中实现单项最小 settle/调度语义。不要批量补 collector，不用伪造 XHR readyState 修复请求发送前的 Promise 卡死。

如果需要 existing-host-first bounded fallback，先调用当前既有 host 实现；边界应来自轻量/无 trace 的多次 settle 分布或保守控制值，并记录 host resolve/reject/timeout 路径。fallback 必须保持 Promise 微任务顺序、resolve/reject 外观及结果对象的 realm/prototype/字段形态，不能从一次重 trace 的卡顿时间推导固定超时。

动态脚本必须保持 URL/hash/source identity。不要为了观察而包装目标 bundle、改写 VMP/handler 或改变 eval/new Function 的父链；只有 trace 证明目标读取 `document.currentScript` 时，才建模同一真实 script element 的 URL、连接状态、ownerDocument 和必要反射外观。

当前 run 只能验证同一 host runtime source/hash、目标资源 URL/hash、profile 与 fixture 输入身份；历史 rtproxy.js 不能验收后续 batch。用户禁止自动化或真实请求时，只运行固定本地资源加 fake response queue 的离线 fixture，显式记录资源/输入 hash，并保持 `request-call` 仅为本地边界证据。

若目标读取、比较或序列化 caught error，按匹配的 `trace_root/exception` 对照 Gecko 的 `name/message`、stack grammar、URL、line/column 与分支消费点。只在已命中的宿主边界做最小异常 shim；不得全局覆写错误，或把浏览器本来也会抛出的异常改成成功路径。

## 响应驱动 runtime 与传输状态

先判断目标属于哪种执行模型：

```text
batch_request_sequence
= 已证明后续 body 不依赖前序网络响应，可一次输出按角色标注的 request sequence

shared_runtime_request_bridge
= 后续 body 依赖前一响应、Cookie、XHR callback 或同 realm 内存；长驻 Node realm 输出 request_out，由 test.py 发网，再把 response_in 回填并继续 callback
```

真实网络始终由 `test.py` 发起。`code.js` 只输出请求材料或维护被证明确需共享的 JS realm 状态，不持有代理、TLS、真实 HTTP Session 或 canonical Cookie jar。

一个出站请求只能有一个 Cookie 发送者。禁止非空 Session jar 与显式 `Cookie` header 叠加；需要精确 Cookie 字符串时使用每次发送前确认 jar 为空、且不跨请求持久化 Cookie 的 wire Session，自动 redirect 默认关闭并手动处理。请求 diff 必须检查实际 wire header 数量，高级请求对象可能看不到客户端自动生成的 Cookie。

每条 Set-Cookie 独立解析和记录，保留 Domain、Path、hostOnly、Secure、HttpOnly、SameSite、Expires/Max-Age 与删除语义；只合并浏览器按 credentials、origin、SameSite/第三方策略会接受的 Cookie。canonical 键使用 `(name, normalized domain, path)`，同名不同域/path 必须并存。accepted Cookie 必须按响应完成顺序在下一请求或 `response_in` 前进入 canonical jar。

shared runtime 回填时，只把当前 origin 可由页面脚本读取的非 HttpOnly Cookie/storage/response 数据回传 Node；HttpOnly Cookie 留在 `test.py` 传输 jar。`response_in` 还要保持脚本可观察的 XHR/fetch 语义，包括 status/statusText/responseURL、body/responseType、可暴露响应头、readyState，以及 load/error/timeout/abort/callback 顺序。

只有 continuation 证据要求重放时，protected replay 才由 canonical 主 Session 自动发送 Cookie，并忠实使用原请求快照；状态改变请求必须记录是否可能已被边缘转发，避免重复副作用。

真实浏览器标记为 credentialless/omit 的 token、preflight 或跨站辅助请求使用隔离的无 Cookie wire Session，不携带也不接管 canonical 主 jar；是否接受其 Set-Cookie 仍按浏览器凭证与 origin 语义判断。

## trace_root/jscall 优先动作

命中 Akamai 后，优先做：

```text
1. 用 `jscall` 与 `http_packet` 确认首页、Akamai 脚本、sensor_data POST、Cookie 更新和目标业务请求
2. 确认失败发生在 TLS/HTTP2 层、challenge 页面层、sensor_data 层还是业务请求层
3. 在 `jscall` 的脚本来源、函数名、调用栈和入参/返回值中搜索 bmak、get_telemetry、sensor_data、_abck、bm_sz、sec-if-cpt-container
4. 用 `jscall` 调用栈、入参/返回值和 `http_packet` 请求记录定位 Akamai 脚本加载点和 sensor_data POST 发起栈
5. 在 `jscall` 与 `http_packet` 记录中确认 XMLHttpRequest / fetch / sendBeacon 的 POST URL、Header、Body 和调用栈
6. 在 `cookie` / `http_packet` 记录中确认 _abck / bm_sz 更新前后，必要时用 `jscall` 对照 `document.cookie`
7. `rtproxy.js` 和 `TraceChrome trace` 记录生成 sensor_data 时实际读取的环境属性
8. 对本地异常、参数长度、Cookie 更新结果和浏览器真实表现做同触发步骤对照
```

rtproxy.js 路由：BMP/sensor-only 按 `signature -> param-env` 首跑；CSC 或最终业务放行链按 `challenge-fast` 首跑。只有 XHR/fetch/sendBeacon 边界不清时短跑 `request-call`，按 receiver、script/site 和 request id 复取，不回退 Proxy。

如果 historical trace seed 可以触发某个 `_abck` 状态变化，只把它作为隔离 marker 验证。不要把旧 `_abck / bm_sz / bm_s / bm_lso / sensor_data` 带入当前动态 JS 的 live 会话；Akamai 校验常与当前脚本、时间、Cookie、IP/TLS 状态绑定，旧 seed 可能污染 fresh 会话并导致当前 BMP 或 CSC 返回失败。

必须区分 warm-profile 与 cold-start 结论。warm profile 的成功 trace 只证明该 profile/cache/cookie 状态可继续推进，不证明纯冷启动稳定。profile/cache 与 trace 输出目录必须分离，清理日志时不得连带删除会话状态；冷启动需要独立验证初始化、连续 telemetry、逐响应 Cookie transition、响应驱动的重试/等待和最终业务放行。不要把 trace 卡顿时长或某次固定延时照搬为通用等待值。

如果升级观测改变页面行为，立即回到干净浏览器基线，缩小 Hook 范围。不要把浏览器侧 Hook、trace、VM tracer 或全局 Proxy 沉淀到本地 `code.js`。

## 本地落地建议

先按依赖关系选择执行结构，不要把所有 Akamai 链路都压成一次性 `sensor_data` 生成：

```text
code.js
├─ 必要浏览器环境骨架
├─ 当前目标版本的 Akamai 脚本或最小入口
├─ 目标链路实际需要的 Cookie / storage / timing 输入
├─ batch 模式：build_akamai_request_sequence(input)
└─ bridge 模式：长驻 realm 接收 state_in/response_in，输出 request_out/state_out

test.py
├─ 建立真实会话
├─ 获取首页和初始 Akamai Cookie
├─ 获取当前 Akamai 脚本
├─ batch 模式：提交完整有序 request sequence，并逐响应维护 Cookie transition
├─ bridge 模式：保持 Node realm，循环 request_out → 发网 → 合并响应状态 → response_in
├─ 按 continuation 证据决定是否重放，并在需要时忠实使用原请求快照
└─ 用 canonical 主 Session 请求业务页面或 API 并验证返回
```

只有已证明后续 body 与前序响应无关时才使用 batch。只要后续 body 依赖响应内容、Set-Cookie、XHR callback 或同 realm 内存，就使用 shared runtime bridge；不得把响应依赖伪装成固定 body 列表。

如果失败点是 TLS / HTTP2 指纹，修复位置在 `test.py` 的请求客户端与传输配置，不在 `code.js`。`code.js` 只负责 JS 环境和保护脚本逻辑。

## 故障分层决策树

按最早断点回溯，避免把不同层的问题混在一起：

```text
本地进程异常或退出，且无 request-call
→ 查 miss/throw/callback/Promise settle/脚本 identity；这是本地 runtime 问题，不是 Akamai 拒绝

request-call 已出现，但抓包中无对应请求
→ 查 bridge、客户端调用和序列化；request-call 只证明 JS 边界

抓包有请求，但实际 wire 出现重复 Cookie 或自动 Header
→ 查 Cookie owner、Session jar 和显式 Header；不要只看高级请求对象

请求到达后返回 challenge、429 或状态 Cookie 未推进
→ 查请求角色、Content-Type、Set-Cookie 接受语义、响应回填和同轮状态

challenge 状态已推进，但业务仍未放行
→ 查 continuation 决策、protected replay 快照、重复提交风险、前置顺序、会话/IP/TLS persona 和业务层输入
```

先回答“请求是否实际出现在 wire 上”，再分析服务端是否拒绝。HTTP `200` challenge、HTTP `429` challenge JSON 和正常业务 JSON 必须按 body 形态、Cookie transition 与最终业务结果区分。

## 常见坑

- 把 TLS reset 当作 JS 补环境问题
- 本地 Node 崩溃、Promise 永久 pending 或 callback 未投递时，因没有网络响应而误判成 Akamai 拒绝
- 把 rtproxy.js `request-call` 当成真实发网、真实 Header 或 TLS 成功证据
- 只看 POST 状态码，不看 `_abck` 是否真实更新
- 复用旧 `_abck / bm_sz / sensor_data`
- 把 historical trace seed cookie 直接回灌到当前动态 JS live 会话，导致 fresh BMP/CSC 状态被旧会话污染
- 遇到 CSC 多段 XHR 时只提交最长 body，或按 body 相等去重；正确做法是保留真实顺序和重复次数，只消除可证明的采集重复
- 把 Akamai POST 总数等同于 `sensor_data` 次数，或把 A completion JSON 误当 B telemetry
- 未确认响应依赖就按固定请求次数、固定 body 数量或固定长度停止 pump/bridge
- 非空 Session jar 与显式 `Cookie` header 同时发送，导致 wire 上出现两个 Cookie header
- 只看高级请求对象的 Header，忽略客户端在 wire 上自动补出的 Cookie、Content-Length、重定向或协议字段
- 无凭证或跨站 token/preflight 请求复用主 Session，错误携带或污染业务 Cookie
- 收到 Set-Cookie 后不按 credentials、origin、SameSite、第三方和删除语义决定是否接受
- 使用旧项目固定宽高、UA、语言、canvas、webgl、audio 指纹
- 页面 `navigator.userAgent` 与 `test.py` 的 wire UA/TLS persona 不一致
- 把 `bmak.get_telemetry()` 视为所有 Akamai 站点的固定入口
- 忽略 `sensor_data` 与当前 Cookie、当前脚本、当前页面 URL 的同轮关系
- 在本地保留大范围 timer 包装、全局 Hook、VM tracer 或全局 Proxy
- 只生成参数，不验证业务接口是否真正返回正常数据
- 遇到 CSC 保护页时仍按标准 BMP 路线硬套
- 因一次无事件成功就断言 Akamai 不校验事件；它只证明当前策略接受该轮被动环境
- 不做当前请求面 diff 就盲目硬编码 Header 顺序、Content-Type、Referer、Origin、TE、HTTP/2 或站点特有 trace header；只保留当前协议和真实请求证明参与的字段
- 把 `_abck` 是否从 `~-1` 变成其它后缀当作通用放行判据
- 用 warm-profile 成功样本宣称冷启动稳定，或清理 trace 时误删 profile/cache/cookie 状态

## 验证重点

最终验证不只看 `sensor_data` 是否存在，还要看：

- 初始 `_abck / bm_sz` 是否来自当前会话
- Akamai 脚本是否来自当前页面、当前版本
- 页面 UA 与 wire UA/TLS persona 是否属于同一浏览器画像
- `sensor_data` POST 的 URL、Method、Header、Body 编码是否与浏览器一致
- 完整请求序列是否按 B sensor、A completion、protected replay、post-release telemetry 分类，并覆盖浏览器真实的顺序、Header 和每次响应后的 Cookie 更新
- 实际 wire 上每个请求的 Cookie header 数量是否为一，且只有一个 Cookie owner
- Set-Cookie 是否逐条记录，并按浏览器凭证、origin、SameSite、第三方和删除语义合并
- POST 后 `_abck` 或相关 Cookie 是否按浏览器同样方式更新
- shared runtime 场景中，response_in 是否在同一 Node realm 继续真实 callback，只回填脚本可见的非 HttpOnly 状态
- 是否保存原请求快照并以 continuation 证据决定重放；发生重放时是否保留原 method、query、raw body/参数顺序、multipart boundary、Content-Type、Origin、Referer 和必要 Header，并避免重复状态改变
- CSC 后保护页是否消失并进入真实业务页面；`sec-if-cpt-container=False` 只能作为部分版本的示例信号，不是通用验收字段
- 带更新 Cookie 请求业务页面或接口是否返回正常业务内容
- 是否分别记录每轮 `challenge_entry`、B/A 次数、request role、状态码、Cookie transition、protected replay 结果和最终业务结果
- transcript 是否记录执行模型及依赖证据、每个 collector 的 settle 状态与首个 blocker、trace 完整性、local request_id 到 wire request 的关联、response completion order、Set-Cookie accepted/rejected reason 和 jar before/after
- 多个 fresh cold-start 会话重新获取页面和脚本后是否仍能稳定复现；缩减 telemetry 前是否有多轮业务放行证据
- 无 synthetic event 与原生时间基线是否单独通过；需要事件或时间改造时是否有当前 proof 链的因果证据
- 如果业务页仍是 challenge、短 HTML、403 或重定向，不能视为通过

## 使用边界

本文只指导优先观察点和常见问题，不提供可直接套用的固定环境值、固定指纹或固定算法。

补入 `code.js` 的任何环境值、API 行为、事件顺序、异常栈、descriptor、prototype、`toString` 外观，都必须来自当前目标的 `jscall` 定位证据和匹配当前目标的 `trace_root/` 真实值。
