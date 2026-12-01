# Kasada 参考文档

本文用于识别和处理 Kasada KPSDK 体系中常见的动态脚本、`/fp`、`ips.js`、`/tl`、二进制指纹 payload 和 `x-kpsdk-*` token 链路。它是经验参考，不是固定套用方案；命中同类目标后，仍必须以当前目标的 `jscall` 定位证据和匹配当前目标的 `trace_root/` 真实证据为准。

## 命中特征

出现以下特征时，可优先按 Kasada 链路分析：

- 请求或响应头中出现 `x-kpsdk-ct`、`x-kpsdk-v`、`x-kpsdk-h`、`x-kpsdk-im`、`x-kpsdk-dt`、`x-kpsdk-cr`
- Cookie 中出现 `KP_UIDz` 或其它 `KP_` 前缀状态
- 页面、脚本或请求路径中出现 `KPSDK`、`p.js`、`ips.js`、`/fp`、`/tl`、`/mfc`
- `/fp` 返回 iframe / HTML 初始化片段，包含 `window.KPSDK`、`KPSDK.now`、`postMessage("KPSDK:...")`
- `ips.js` 执行后自行发起 `POST /tl`
- `/tl` 请求常见 `Content-Type: application/octet-stream`，Body 是二进制指纹 payload
- 成功响应常见返回新的 `x-kpsdk-ct`，并伴随 `x-kpsdk-cr: true` 或 Cookie 更新
- 目标没有 `_abck / bm_sz`，不要误判为 Akamai BMP

Kasada 的核心通常不是“调用某个公开函数拿 token”，而是让当前 KPSDK 动态脚本在正确环境、当前 Cookie 和当前 Header 下自己走到 `/tl` 请求边界。

## 常见链路

典型链路是：

```text
请求受保护页面
→ 获取初始 Cookie / KPSDK 状态
→ 加载 p.js 或主 KPSDK 脚本
→ 请求 /mfc 获取或确认 x-kpsdk-h 等配置状态
→ 请求 /fp 获取 iframe HTML / KPSDK 初始化片段
→ 从 /fp 或页面中定位当前 ips.js
→ 执行当前 ips.js
→ ips.js 通过 XHR / fetch 发出 POST /tl
→ /tl body 为当前环境生成的二进制 payload
→ 服务端返回新的 x-kpsdk-ct / x-kpsdk-cr / KP_UIDz
→ 带当前 token、Cookie 和 Header 请求业务接口
```

这条链路最重要的是“同一轮对应关系”：

```text
当前页面或 /fp HTML
当前 p.js / ips.js
当前 KP_UIDz
当前 x-kpsdk-v / h / im / dt
当前 /tl URL
当前 /tl 二进制 body
当前 x-kpsdk-ct
当前业务请求 Header / Cookie
```

这些内容必须来自同一轮运行。不要复用旧 `ips.js`、旧 `/fp`、旧 `/tl` body、旧 `x-kpsdk-ct` 或旧 `KP_UIDz`。

## 可切换指纹档案

当 Kasada 任务存在多个浏览器采集档案或用户要求换指纹时，必须同时读取 references/workflow-fingerprint-profile-switching.md。一个完整 profile 由 JS 环境、UA/UA-CH、Accept-Language、Header family、TLS/HTTP2 persona、route scope 和会话状态共同构成，不是只替换 Canvas、WebGL、UA 或 TLS 的字段表。

- 每个真实运行轮次在首个入口请求前锁定 profile_context 和 profile_scope_key。scope 至少绑定 profile hash、target origin、transport persona 和非敏感 route label；profile 或 scope 变化时默认创建 fresh HTTP session、fresh local/session storage 和 fresh 动态资源获取。
- KP_UIDz、KP_UIDz-ssn、x-kpsdk-ct、x-kpsdk-h、x-kpsdk-im、Cookie、当前 p.js/ips.js URL/query/body、当前 /tl URL/body 和服务器返回 token 都只能在同一 profile scope 内流转。切换 profile 后不得复用旧值，除非当前目标浏览器证据明确证明可迁移。
- 每次线上验证从当前入口页或 /fp 重新获得动态资源，并记录 ips.js、iframe HTML、worker/config/payload 的 URL、query hash、content hash 和角色。固定文件只可用于离线 diff 或 staging，不能成为另一个 profile 的线上输入。
- 局部混合、仅切 TLS、仅切 Canvas/WebGL 只能标记为 experimental_hybrid 的单因素 A/B。不得把它的结果写成稳定 profile，且不得据此改变其他环境字段。
- 多 profile 验证必须串行。每轮记录 profile id/hash、transport persona、脱敏 route label、state action、资源 hash、/tl 状态、content type、Cookie 名称变化和最终业务状态，不记录 Cookie 值或代理凭据。
- 对存在 reload 型成功语义的目标，非空 /tl body 或 HTTP 200 都不足以通过。/tl 返回 text/plain 空响应、未出现当前轮放行 Cookie/token、或 final GET 仍为 429/403 时必须归类为失败；可使用 TL_EMPTY、TL_TIMEOUT、IPS_TIMEOUT、PROXY_ERROR、FINAL_429 等细分类。

### 同轮动态执行与 HTTP 会话

Kasada 任务里“动态 JS”不等于“浏览器自动化”。可接受的稳定路线是用本地 HTTP 客户端建立真实会话，动态下载当前轮 `ips.js`，再由本地 `code.js` 运行当前脚本产出 `/tl` 请求材料，最后回到同一个 HTTP 会话提交 `/tl` 并验证业务接口。

落地时优先保持这些边界：

- 每次真实验证都重新访问入口页或 `/fp`，拿当前 Cookie、`x-kpsdk-ct`、`x-kpsdk-im` 和当前 `ips.js` URL。
- 固定保存的 `ips.js` 只作为本地 diff / 补环境基线，不作为线上验收输入。
- `/tl` 成功后要继续处理 301/302 导航、站点 session Cookie、Bearer 类 Cookie、`dwsid/sid/dwac_*` 等业务会话状态。
- 若站点要求 `/mfc` 返回 `x-kpsdk-h`，必须在同会话中请求 `/mfc`，再把 `x-kpsdk-h` 和最新 `x-kpsdk-ct` 带到业务数据接口。
- HTTP 客户端要匹配浏览器侧 TLS/HTTP/UA/压缩/Referer/Origin/Sec-Fetch 轮廓；Python 标准客户端失败时，优先用 `curl_cffi` 的 Firefox/Chrome impersonate 复核，不要先回到浏览器自动化。
- 多轮复测应顺序执行，避免并发把风控噪声引入补环境判断。

## 动态脚本处理

Kasada 常见使用 VMP 或高度混淆的动态脚本。处理时优先按浏览器真实执行链外围定位，不要先假设能静态还原，也不得在 VMP 内下探针或插装补环境。

优先确认：

- `p.js`、`ips.js`、`/fp`、`/mfc`、`/tl` 的实际顺序
- `ips.js` 是在主窗口、iframe、worker 还是其它上下文执行
- `/tl` 是由 XHR、fetch 还是 sendBeacon 发出
- `/tl` body 是 `ArrayBuffer`、`Uint8Array`、Blob、form 还是字符串
- `x-kpsdk-*` Header 哪些由脚本生成，哪些来自服务端响应
- `KP_UIDz` 与 `/tl` body 是否绑定当前会话
- token 后业务请求是否还需要特定 Header、Referer、Origin、UA 或前置请求

如果目标参数由动态 JS 生成，先把本轮可验证的 JS 固定到本地 `code.js` 中，确认本地能稳定走到 `/tl` payload 或目标 token 后，再恢复到 `test.py` 动态获取当前脚本做联动测试。

动态脚本调试时不要把“固定基线完全一致”当作最终成功条件。固定 `ips.js` 的 stringify 数组、内部 diff、局部 fingerprint 字段可能随脚本轮次、Cookie、随机数和时间状态变化；真正的收敛口径应是当前轮 `/tl` 响应和后续业务接口放行。固定基线只用于定位“哪个环境面明显不对”。

对于 Kasada 的固定 ips.js stringify、解密 tlbody、明文数组、/tl body 长度或 index diff，必须先读取 references/workflow-payload-evidence-gate.md。匹配 TraceChrome trace、rtproxy.js、当前资源/会话 scope 和完整请求面尚未审计闭合时，禁止把差异逐字段硬对齐。scoped_exhausted 后也只能将差异映射回具体外围 API、请求字段或状态证据；无法映射时停止，不得写入环境补丁或 VMP 诊断。

## 参数产出方式

Kasada 场景里的目标值常见是请求边界产出，而不是函数直出。

可能的目标包括：

- `/tl` 完整二进制 body
- `/tl` 请求 Header 中的 `x-kpsdk-*`
- 服务端返回的 `x-kpsdk-ct`
- `KP_UIDz`
- 放行业务请求所需的 Header / Cookie 组合

如果 `/tl` body 只能在 XHR / fetch 边界出现，不要强行寻找单独返回函数；应复现最小 KPSDK 执行链，并在稳定入口中返回完整 `/tl` 请求材料。

本地稳定入口可以按目标命名，例如：

```js
function get_kasada_tl_payload(input = {}) {
  const request = run_current_kpsdk(input);
  return {
    url: request.url,
    headers: request.headers,
    bodyBase64: request.bodyBase64,
  };
}

function get_x_kpsdk_ct(input = {}) {
  const tl = get_kasada_tl_payload(input);
  return submit_or_extract_kpsdk_token(tl);
}
```

这里的 `run_current_kpsdk` 不是固定函数名，而是指 `code.js` 中实际驱动当前 KPSDK 动态脚本、补齐环境、拿到 `/tl` 请求材料的最小包装逻辑。

## 常见环境面

Kasada 常见会触达这些环境面：

```text
navigator.userAgent / platform / language / languages / webdriver
navigator.plugins / mimeTypes / hardwareConcurrency / maxTouchPoints
screen.width / height / availWidth / availHeight / colorDepth
window.innerWidth / outerWidth / devicePixelRatio / visualViewport
document.cookie / referrer / readyState / visibilityState
location.href / origin / ancestorOrigins
iframe.contentWindow / contentDocument / postMessage / message
localStorage / sessionStorage / history
performance.now / timing / getEntries
Date / Math.random / crypto.getRandomValues
canvas 2d / toDataURL / getImageData / measureText
WebGL getParameter / getExtension / readPixels / shader precision
AudioContext / OfflineAudioContext / AudioBuffer
MouseEvent / KeyboardEvent / TouchEvent / PointerEvent
setTimeout / setInterval / requestAnimationFrame / queueMicrotask
XMLHttpRequest / fetch / Headers / Request / Response
ArrayBuffer / Uint8Array / Blob / TextEncoder
```

这些值、行为、descriptor、prototype、`toString`、异常栈和事件顺序不能猜。命中新目标时，必须从当前 `jscall` 定位证据和匹配 `trace_root/` 的目标参数相关证据中取真实值。

### Firefox/Gecko 高价值外观

当目标链路使用 Firefox/Gecko 证据或 HTTP 侧用 Firefox impersonate 验证时，以下外观在 Kasada 动态脚本中优先级较高。只有当前目标的 exception / jscall / domtrace 证明触达时才补入：

- `Navigator.prototype.languages`、`Navigator.prototype.hardwareConcurrency` 等 getter 的非法 receiver 行为。Firefox 会对非 Navigator receiver 抛特定 `TypeError`，正常 `navigator` 读取仍必须返回真实值。
- `structuredClone(navigator.plugins)` / `structuredClone(navigator.mimeTypes)` 的异常外观。Firefox 对 `PluginArray` / `MimeTypeArray` 可抛 `DataCloneError: PluginArray object could not be cloned.`；不能落到 Node 原生 `structuredClone`，否则错误消息、栈或函数源码会暴露宿主。
- 动态 `Function` / eval 生成代码的错误栈外观。Firefox 栈常见 `anonymous/<@... line 1 > Function:3:<column>` 形态；如果目标把 stack 纳入 fingerprint，需按当前 trace 对齐。
- iframe / frame window 中的同名宿主函数。主 window 补了 `structuredClone`、navigator brand 或关键构造器后，frame window 也要保持同源复制或同等外观，否则跨上下文读取会暴露差异。
- 不要只补 getter 返回值。brand、descriptor、prototype、`toString`、异常 constructor、`name/message/stack` 都可能被同时读取。

## trace_root/jscall 优先动作

命中 Kasada 后，优先做：

```text
1. 用 `jscall` 与 `http_packet` 确认页面、p.js、/mfc、/fp、ips.js、/tl 和业务请求
2. 用 `jscall` 调用栈、入参/返回值和请求边界定位 /tl 发起栈、iframe 上下文和 KPSDK 初始化入口
3. 在 `jscall` 的脚本来源、函数名、调用栈和入参/返回值中搜索 KPSDK、x-kpsdk、KP_UIDz、ips.js、postMessage、/tl、/fp、/mfc
4. 在 `jscall` 与 `http_packet` 记录中确认 /tl URL、Header、Body 类型、Body 长度和调用栈
5. 在 `jscall`、`storage` 和 `domtrace` 记录中确认 postMessage、iframe load、document.cookie、localStorage 的跨上下文状态
6. `rtproxy.js` 和 `TraceChrome trace` 记录生成 /tl body 时实际读取的环境属性
7. 对本地异常、/tl body 长度、Header、token 响应和浏览器真实表现做同触发步骤对照
```

jscall/http_packet/trace 证据只用于定位和对照。不要把大范围 Hook、Proxy、VM tracer、解释器框架、VMP 探针或调试插桩沉淀到本地 `code.js`。

## 本地落地建议

如果采用本地补环境路线，推荐结构是：

```text
code.js
├─ 必要浏览器环境骨架
├─ 当前目标版本的 KPSDK 动态脚本或最小加载入口
├─ iframe / postMessage / XHR / fetch 的最小宿主对象实现
├─ get_kasada_tl_payload(input)
└─ get_x_kpsdk_ct(input) 或 build_kasada_headers(input)

test.py
├─ 建立真实会话
├─ 获取当前页面、/mfc、/fp、ips.js 和当前 Cookie
├─ 调用 code.js 生成本轮 /tl 请求材料
├─ 提交真实 /tl 获取当前 x-kpsdk-ct / KP_UIDz
└─ 带当前 Header / Cookie 请求业务接口并验证返回
```

本地 `XMLHttpRequest` / `fetch` 的实现只能作为目标脚本运行所需的最小宿主对象和输出边界，不应扩展成长期调试 Hook 框架。

真实请求脚本的 `ok` 判定必须收紧到完整链路，不要只看 Node 是否产出 `/tl` body。建议至少包含：

- `code.js` 运行成功，并捕获到当前轮 `/tl` 请求材料。
- `/tl` HTTP 状态和响应体符合目标成功形态，例如 `200`、`{"reload":true}`、`x-kpsdk-cr: true` 或新 `x-kpsdk-ct`。
- `/tl` 后首页或原业务页不再是 challenge / 429 / 403，而是正常 document。
- `/mfc` 成功并拿到业务接口需要的 `x-kpsdk-h` 时，数据接口必须带上它。
- 至少一个稳定业务 JSON 接口返回可解释业务字段；电商类可验证商品详情、搜索总数、首个商品字段等。
- 连续多轮动态下载脚本复测通过，且每轮 `ips.js` byte length / sha256 可变化但业务结果稳定。

## 常见坑

- 把 Kasada 误判为 Akamai，去找 `_abck / bmak / sensor_data`
- 复用旧 `ips.js`、旧 `/fp`、旧 `/tl` body 或旧 `x-kpsdk-ct`
- 只看 `/tl` 返回 token，不验证业务接口是否放行
- 只看本地固定 `ips.js` 基线 diff，不回到当前轮真实 `/tl` 和业务接口验收
- 把动态 JS 误解成浏览器自动化；正确做法是动态下载当前脚本，由本地补环境产出请求材料，再用 HTTP 会话验收
- 忽略 `/tl` body 与当前 Cookie、Header、脚本版本和 iframe 上下文的同轮关系
- 把二进制 body 当字符串处理，导致长度、编码或字节内容变化
- 在本地长期保留大范围 VM tracer、全局 Proxy、全局 Hook 或解释器插桩
- 使用 catch-all 异常吞掉 VM 的非环境异常，导致脚本状态污染或死循环
- 把所有 `unhandledRejection` 都当阻断项追。若当前轮 `/tl`、首页和业务接口已经放行，残留的目标脚本内部 `ue` / telemetry 错误应记录为残留，不要继续盲补无关环境
- 过早暴露不完整的 canvas、webgl、audio、iframe 或 postMessage 能力，反而改变 `/tl` body
- 只补对象存在性，不补 descriptor、prototype、native 外观、异常和事件顺序
- 忽略 Header 大小写、顺序、Content-Type、Origin、Referer、UA 和 Cookie 合并细节

## 验证重点

最终验证不只看 `x-kpsdk-ct` 是否存在，还要看：

- 当前 `/fp`、`ips.js`、`KP_UIDz`、`x-kpsdk-*` 和 `/tl` body 是否同轮对应
- `/tl` body 字节长度和类型是否与浏览器一致
- `/tl` Header、Content-Type、Origin、Referer、Cookie 是否与浏览器一致
- `/tl` 响应是否返回当前可用的 `x-kpsdk-ct` 和通过状态
- 带 token 后业务接口是否返回正常业务数据，而不是 403、429、空数据或二次 challenge
- 多轮重新获取动态脚本后是否仍能稳定生成和验证
- 汇总脚本是否从单次 artifact 中读取真实状态码，而不是在 PowerShell / shell 管道中把嵌套数组展开后误汇总为空值

## 使用边界

本文只指导优先观察点和常见问题，不提供可直接套用的固定环境值、固定指纹或固定算法。

补入 `code.js` 的任何环境值、API 行为、事件顺序、异常栈、descriptor、prototype、`toString` 外观，都必须来自当前目标的 `jscall` 定位证据和匹配当前目标的 `trace_root/` 真实值。
