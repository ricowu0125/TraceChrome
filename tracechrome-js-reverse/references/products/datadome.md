# DataDome 参考文档

本文用于识别和处理 DataDome Bot Management / Device Check / Captcha 链路，重点覆盖 `datadome` cookie、`ct.captcha-delivery.com/i.js`、`geo.captcha-delivery.com/interstitial`、`geo.captcha-delivery.com/captcha`、`x-datadome`、`x-datadome-cid`、`dd` / `ddm` 配置、`payload` / `plv3`、`view:"redirect"`、`view:"captcha"`、`dm=cd` / `dm=dc_ir` 和 `ir` 失败码。

它是经验参考，不是固定套用方案。命中 DataDome 后，仍必须以当前目标的业务 URL、当前 trace、当前 SDK 文件、当前 cookie scope、当前 POST 响应和最终业务页 / 业务接口验收为准。

## 命中特征

出现以下特征时，优先按 DataDome 链路分析：

- Cookie、Set-Cookie、请求头、响应头、响应体或日志中出现 `datadome`。
- 初始业务页返回短 HTML，含 `Please enable JS and disable any ad blocker`。
- 初始业务页 HTML 内联 `var dd={...}`，常见字段包括 `rt`、`cid`、`hsh`、`hash`、`b`、`s`、`e`、`qp`、`host`、`cookie`。
- 响应头出现 `x-datadome`、`x-datadome-cid`，或 `access-control-expose-headers` 暴露 `x-dd-b` / `x-set-cookie`。
- 页面加载 `https://ct.captcha-delivery.com/i.js`。
- 请求链出现 `https://geo.captcha-delivery.com/interstitial/?initialCid=...&hash=...&cid=...&referer=...&s=...&e=...&b=...&dm=...`。
- interstitial POST 到 `https://geo.captcha-delivery.com/interstitial/`，body 中包含 `payload`、`plv3`、`env`、`userEnv`、`cid`、`hash`、`s`、`b`、`dm`、`ddMessageFormat` 等字段。
- interstitial POST JSON 响应包含 `cookie`、`view`、`url`、`xddb`，其中 `view` 常见为 `redirect` 或 `captcha`。
- captcha URL 出现 `https://geo.captcha-delivery.com/captcha/?...&ir=...&dm=dc_ir...`。
- 页面或日志出现 `DataDome device check`、`captcha-delivery`、`ddCaptchaEncodedPayload`、`captchaChallengePath`、`sliderCaptcha`、`sendPayload`。

读取本文件后，仍要按当前目标实际命中的题型决定是否继续读取滑块 / 点选等验证码专项文档。没有真实题面时，不要强行套滑块流程。

## 标准链路

典型 DataDome 入口是业务域先被拦截，再跳到 DataDome 设备检查，而不是直接访问 DataDome 官网。

```text
业务 URL
-> 403 / block HTML，内含 var dd 和 i.js
-> GET https://ct.captcha-delivery.com/i.js
-> GET https://geo.captcha-delivery.com/interstitial/?...&dm=cd
-> 可能第二轮 GET interstitial，常见带 cntr=2
-> POST https://geo.captcha-delivery.com/interstitial/
-> JSON 返回 datadome cookie + view + url
-> 把同轮 cookie 写回业务域
-> retry 原业务 URL / 原业务接口
-> 以业务响应是否放行为最终结论
```

不要把 `datadome.co` 视为默认业务目标。只有用户明确目标就是 DataDome 官网时，`datadome.co` 才能作为最终业务验证口径。其他站点必须回到原业务域，例如 `www.neimanmarcus.com`。

## 验收分层

DataDome 任务必须把以下三层结果分开记录：

```text
device-check POST accepted
= interstitial POST 返回 HTTP 200，且响应 JSON 可解析

DataDome cookie issued
= POST JSON 中有 fresh datadome cookie，Domain/Path/SameSite/Secure 与当前业务域匹配或可被正确写入

business accepted
= 带该 cookie retry 原业务 URL / 原业务接口后得到预期业务响应，不再返回 DataDome block / captcha / Please enable JS
```

`view:"redirect"` 是较干净的无感通过形态，通常表示 DataDome 让前端直接跳回业务页。

`view:"captcha"` 不必然等于业务失败。有些样本会在 `view:"captcha"` 的同时下发可用 `datadome` cookie；这时必须把 cookie 写入业务域并 retry 原业务 URL。如果业务页 `200 blocked=false`，可以声明“业务页动态请求成功”，但不能声明“interstitial POST 已无感 redirect”。

没有 no-cookie 对照时，不要直接断言 cookie 有效。推荐至少做一次低成本对照：

```text
fresh session, no datadome cookie, GET 业务 URL
-> 若返回 403 / block markers

same business URL with fresh issued datadome cookie
-> 若返回 200 且不含 block markers

结论：该 datadome cookie 对业务域放行有效
```

## 关键观察点

优先固定以下证据，不要一上来补全整套浏览器：

- 初始 403 HTML：保存 `var dd` 原始字段、`x-datadome`、`x-datadome-cid`、`set-cookie` 和 `i.js` URL。
- `i.js` 版本和 hash：确认当前目标是否复用同一 SDK，不要跨域、跨时间硬套旧 JS。
- interstitial GET：保存完整 URL、`ddm` / `window.interstitialCallback` 配置、`dm`、`s`、`b`、`hash`、`initialCid`、`cid`、`e`。
- interstitial POST：保存 request body 长度、字段集合、`payload` / `plv3` 长度、请求头、`Idempotency-Key`、Referer。
- POST 响应：保存 `view`、`cookie` 的 Domain/Path/Max-Age/SameSite/Secure、`url`、`xddb`、captcha URL 中的 `ir` 和 `dm`。
- 业务 retry：保存最终业务 URL、HTTP status、block markers、页面标题或业务 JSON 状态。
- no-cookie 对照：保存同一业务 URL 不带 `datadome` 时的 status 和 block markers。

如果本地生成 body，用 `test.py` 或等价请求层统一发真实请求；`code.js` / `runtime/*.code.js` 只负责本地 JS 执行和参数生成，不负责保存 live cookie 或直接判定业务成功。

## 常见坑

- `Please enable JS and disable any ad blocker` 是 DataDome 的拦截 HTML 文案，不等于浏览器真的禁用了 JS，也不等于 ad blocker 真的存在。先看是否包含 `var dd`、`i.js` 和 interstitial 链。
- 只看到浏览器页面空白不能判定失败。要看网络：interstitial POST 是否 200、POST 是否返回 cookie、业务页 retry 是否 200。
- 只访问 `datadome.co` 不代表目标站点通过。必须回到用户的真实业务域。
- 只复用历史 trace cookie 不算动态成功。需要当前链路 fresh 生成 cookie，并用同轮 cookie retry 业务页。
- `view:"captcha"` 不等于最终失败；`view:"captcha"` + cookie + 业务页 200 是业务通过，但应明确记录“POST 仍不是 redirect”。
- `view:"redirect"` 不等于业务通过；仍要跟随或手动 retry 原业务 URL，确认业务响应。
- captcha URL 复用常因 session / IP / cookie 不匹配进入 hard block，不能把这种页面当作滑块题面。
- 多次请求 captcha / check 会升级难度或进入 IP hard block。live 验证应受控单次执行，失败时保存 artifacts 后停止。
- 多次 trace 没有出现滑块时，不要强行构造滑块轨迹。只有实际出现题面、图片和提交边界后，才进入视觉 API / 轨迹 proof。
- DataDome 的 `payload` / `plv3` 长度会随随机、环境、轮次波动；长度只能作为辅助指标，不能单独作为成功口径。
- 不要按单次 trace 硬填随机值、CSS 像素、Date 耗时或 `performance.now()`。先证明它进入服务端判定，并且多样本稳定。
- 不要在 VMP / VM loop / opcode handler 内下探针。只能从外部 DOM/BOM/CSSOM/host API、请求边界、trace 证据和响应差异推进。
- Chrome、curl_cffi、Firefox/Gecko 的 TLS、DOM、Error.stack、CSSOM、WebGL、timer 和 Cookie 行为可能不同。若成功样本来自 Firefox/TraceChrome，最终判断也优先用 Firefox/TraceChrome 口径。

## 补环境优先级

DataDome 常触达的外部环境面包括：

- `navigator`、`screen`、`location`、`history`、`localStorage`、`sessionStorage`、`document`、`window`、iframe realm。
- `performance`、`performance.timing`、navigation entries、visibility entries、RAF、timer、Promise 调度。
- `Error.stack`、Function native `toString`、`atob` / `btoa` 命名与 native 外观。
- DOM prototype / constructor / `Object.prototype.toString` / `instanceof` / descriptor / ownKeys。
- CSSOM：`getComputedStyle`、custom properties、animation 位置、`offsetWidth` / `clientWidth`、style parsing。
- Canvas 2D、WebGL readback、unused uniform 行为、SVG / DOM layout。
- `Worker`、iframe `contentWindow`、structured clone、MessageEvent 时序。
- `Permissions.query`、`StorageManager.estimate`、`MediaSource.isTypeSupported`、`navigator.gpu` / GPU adapter。

每个候选项都要先由本地异常、rtproxy.js、请求 diff、payload diff 或 live 响应形成候选，再回到匹配目标的 trace / browser evidence 取真实值和外观。不要把产品文档里的字段直接当作补环境值。

## Neiman Marcus 会话 019f31bd-66c9-7ec1-a80c-a5065902f433

本项目的真实目标是 `https://www.neimanmarcus.com/`，不是 `https://datadome.co/`。会话中先采到过 `datadome.co` 自家站点链路：初始 403 -> `i.js` -> interstitial POST 200 -> `view:"redirect"` -> `datadome.co` 200。这个样本只能证明 DataDome 自家站点通过，不能作为 Neiman Marcus 业务通过证据。

随后修正目标并采集 Neiman Marcus：

```text
GET https://www.neimanmarcus.com/ -> 403
GET https://ct.captcha-delivery.com/i.js -> 200
GET https://geo.captcha-delivery.com/interstitial/?... -> 200
POST https://geo.captcha-delivery.com/interstitial/ -> 200
GET https://www.neimanmarcus.com/ with datadome cookie -> 200
```

后续本地 `code.js` 负责从 interstitial packet 生成 device-check POST body，`test.py` 负责真实请求链和业务 retry（历史复盘案例使用了与采集同源的浏览器 TLS/HTTP2 客户端）。

最新有效结果：

```text
client=firefox/marionette
initial_status=403
post_status=200
post_view=captcha
generated_payload_len=6479
generated_plv3_len=395
captcha_url contains ir=503011&dm=dc_ir
cookie=datadome=...(len=128), Domain=.neimanmarcus.com
business_status=200
blocked=false
live_requests=6
```

no-cookie 对照也已验证：

```text
fresh profile, no datadome cookie, GET https://www.neimanmarcus.com/
-> status=403
-> blocked=true
-> contains captcha-delivery.com / var dd / DataDome device check

local Python curl_cffi Firefox impersonate, no cookie
-> status=403
-> blocked=true
-> contains Please enable JS / captcha-delivery.com / var dd
```

因此该项目可以声明：本地动态生成的 DataDome POST 返回 cookie 对 Neiman Marcus 业务首页放行有效。不能声明：interstitial POST 已完全收敛到成功 trace 的 `view:"redirect"`。

## 本项目遇到的难点与解决路径

| 难点 | 证据 | 处理方式 |
| --- | --- | --- |
| 目标误判 | `datadome.co` 自家站点 200，但用户目标是进入 Neiman Marcus 前的 DataDome | 进展清单修正最终口径：必须回到 `www.neimanmarcus.com` 业务页 |
| 页面文案误判 | 截图和 no-cookie 响应显示 `Please enable JS and disable any ad blocker` | 归类为 DataDome block HTML，继续看 `var dd`、`i.js`、interstitial |
| 轻量 trace 不等于完整补环境证据 | 早期轻量样本缺少独立 `jscall/` 分区 | 先用 HTTP packet / POST body / stack 定请求边界，必要时再定向补采 |
| 客户端 TLS/连接不稳定 | 历史案例中偶发连接超时或 `PR_END_OF_FILE_ERROR` | `test.py` 增加会话重试，并保持与 TraceChrome 采集一致的 TLS/HTTP2 指纹 |
| curl_cffi 可 POST 但业务不过 | `curl_cffi` POST 200 `view:"captcha"`，业务页仍 403 | 最终以与真实采集一致的浏览器协议/TLS 口径验收，不把不一致的客户端作为等价证据 |
| captcha 请求升级 | 复用 captcha URL 或多次请求后出现 hard block / `You have been blocked`，无 `captchaChallengePath` | 停止盲目请求；没有真实题面时不进入滑块识别 |
| `view:"captcha"` 判断边界 | 最新成功 POST 仍是 `view:"captcha"`，但返回 cookie 后业务页 200 | 把“业务页动态成功”和“POST redirect 未收敛”分开记录 |
| Cookie 有效性验证 | 需要证明不是业务页本来就能进 | 做 no-cookie 对照：首页 403；带 fresh POST cookie：首页 200 |
| 剩余离线 diff | `plv3` 395/396 vs 399/400，剩余 `2w0jMk/Mre1vt/H1yIBp/dZDUJL/GFZEGB/CUu1rJ` | 不硬填单次随机 / CSS / Date / VM loop 值，只从外部 host API 继续收敛 |
| VMP 诱惑 | `CUu1rJ` 对应 VM loop count，单点 `performance.now` 不收敛 | 严禁 VMP/opcode/handler 插桩，回到 DOM/BOM/CSSOM/WebGL/Canvas 外围证据 |

## 交付记录建议

命中 DataDome 的进展清单至少记录：

- 业务目标 URL 和最终业务验收口径。
- DataDome 命中特征：`datadome` cookie、`captcha-delivery.com`、`x-datadome`、`var dd`、interstitial / captcha URL。
- 成功 trace 与当前 live 的关系：同域、同 SDK、同 hash / `s` / `b`，还是版本不同。
- 当前 interstitial POST 响应形态：`view=redirect`、`view=captcha`、是否返回 cookie、是否有 `ir`。
- cookie scope：Domain、Path、Secure、SameSite、Max-Age。
- no-cookie 对照结果。
- 带 cookie 业务 retry 结果。
- 是否出现真实 captcha 题面；如果没有，明确写“不构造滑块轨迹”。
- 请求次数和风控升级风险；失败后保存 artifacts 并停止。

## Mouser live captcha/check 无感链路（会话 019f31bd-66c9-7ec1-a80c-a5065902f433）

本轮目标是 `https://www.mouser.cn/` 首页真实触发 DataDome 并通过业务首页。该链路不是复用 trace 中的 `datadome` cookie，也不是复用 trace 成功 `/captcha/check` 的 `ddCaptchaEncodedPayload` / `plv3`，而是每轮从 live 首页 403 中提取 `var dd`，拉 live captcha 页，再用本地补环境执行 DataDome 页面自身逻辑生成 fresh check 参数。

有效链路：

```text
fresh requests.Session, no historical datadome cookie
GET https://www.mouser.cn/
-> 403
-> x-datadome: protected
-> HTML var dd={cid,hsh,b,s,e,host,cookie}

GET https://{dd.host}/captcha/?initialCid={dd.cid}&cid={dd.cookie}&referer=https%3A%2F%2Fwww.mouser.cn%2F&hash={dd.hsh}&t=fe&s={dd.s}&e={dd.e}&b={dd.b}&dm=dc_to_js59
-> 200
-> var ddm / window.captchaCallback / sliderCaptcha present

node code.js - < live captcha html/json input
-> generated_ok=true
-> fresh ddCaptchaEncodedPayload + plv3
-> payload_matches_trace=false
-> plv3_matches_trace=false

request live /captcha/check in same session
-> check_status=200
-> check_cookie_len≈128

retry https://www.mouser.cn/ in same session
-> business_status=200
-> business_blocked=false
-> title contains Mouser Electronics
```

该形态可记录为“脚本层无感通过”：确实先触发了 DataDome 403 / captcha 页 / `/captcha/check`，且业务首页最终 200；但没有进入人工滑块识别和轨迹求解。页面中出现 `sliderCaptcha` 只能说明 captcha 页具备滑块组件能力，不能直接判定本轮需要构造滑块轨迹。只有 live 证据出现真实图片题面、answer/proof 字段、轨迹提交边界，且 `/captcha/check` 依赖这些字段时，才进入滑块专项文档。

连续两次有效验收应记录这种格式：

```text
homepage_trigger_status=403
homepage_trigger_x_datadome=protected
captcha_status=200
captcha_has_ddm=true
check_status=200
business_status=200
business_blocked=false
business_title_present=true
payload_matches_trace=false
plv3_matches_trace=false
manual_check_cookie_injected=false
```

## Mouser 难点与解决方式

| 难点 | 证据 | 处理方式 |
| --- | --- | --- |
| 不能复用 trace 成功样本 | 用户明确要求 live 触发；验收输出必须有 `payload_matches_trace=false`、`plv3_matches_trace=false` | `test.py` 默认 live，从首页 403 解析本轮 `var dd`，只把旧 trace 留作 `--offline` 回归 |
| 判断“无感”还是“滑块” | live captcha 页含 `sliderCaptcha`，但本地调用页面自身 `sendPayload` 后 `/captcha/check` 200，业务首页 200 | 记录为脚本层无感 check；不构造鼠标轨迹，不进入视觉/滑块求解，除非新 live 证据证明题面和 proof 进入 check |
| VM 全局对象错位 | 普通 Node 与 rtproxy.js 均出现 `Bind must be called on a function`，receiver 是 VM global wrapper | 用真实 `window` 创建 vm context：`window/self/globalThis` 指向同一对象，并在 context 内对齐 `Function/eval` |
| `createElementNS.apply` 阻塞 | rtproxy.js 显示 `document.createElementNS` 缺失后读 `.apply`；TraceChrome trace 有 XHTML script/div/style/link 与 SVG `g` | 实现 `document.createElementNS`，补 namespace/localName、SVGElement/SVGGElement 原型和构造器 |
| `innerHTML` 后 `cssText` 异常 | DataDome 写隐藏 style 片段后访问 `child.style.cssText`；TraceChrome trace 有 `CSSStyleDeclaration.set cssText` | `innerHTML` 做浅解析并维护父子节点；元素稳定返回 `CSSStyleDeclaration`，支持 `cssText/setProperty/getPropertyValue` |
| `lastChild.offsetWidth` 阻塞 | rtproxy.js 显示 `lastChild` 缺失；TraceChrome trace 有 `NodePrototype.firstChild` descriptor 和多类 `Node.get lastChild` | 在 Node/Element 原型补 `firstChild/lastChild/previousSibling/nextSibling/firstElementChild/lastElementChild/childElementCount`，区分 `childNodes` 与 `children` |
| WebGL 指纹不能臆造 | TraceChrome trace 观测 `getParameter(7936) -> Mozilla`、renderer 为 ANGLE/Intel Direct3D11 形态 | 只按 TraceChrome trace 命中的 vendor/renderer 对齐；未命中的 `navigator.keyboard/getBattery` 等不补 |
| live captcha HTML 过大 | captcha 页约 600KB，Windows 命令行 JSON 参数容易超限 | `code.js` CLI 支持 `node code.js -` stdin、`CODEX_INPUT_FILE` 与 `@file` 输入 |
| live captcha URL 拼接易错 | Mouser 首页 403 的 `var dd` 同时给 `cid` 与 `cookie`；仅套旧 captcha URL 会失效 | 使用 live `dd.host/dd.cid/dd.cookie/dd.hsh/dd.s/dd.e/dd.b` 组 URL，Mouser 本轮 `cid` 取 `dd.cookie`，`dm=dc_to_js59` |
| `/captcha/check` 后 cookie 注入边界 | check JSON 返回 cookie；但手动覆盖进 `requests` jar 后再次 403，同 session 自然状态 retry 首页通过 | Python requests 链路记录 `manual_check_cookie_injected=false`，保留同轮 session 状态重试业务页；浏览器链路仍需按 cookie/postMessage/document.cookie 证据判断 |
| 本机 TLS/CA 干扰 | requests 证书链校验失败，偶发 TLS EOF | 这是本地 requests 环境问题；live 使用 `verify=False` 与短重试，不把它归因到 DataDome 参数失败 |

## Mouser 后续复用规则

- 先确认目标业务首页 no-cookie 是否真实 403，并记录 `x-datadome`、`var dd`、`captcha-delivery` 证据。
- 每轮 live 都必须从当前 `var dd` 构造 captcha URL，不能复用 trace cookie、trace captcha URL 或 trace `/captcha/check` query。
- `code.js` 只负责本地 JS 与补环境生成 fresh 参数；`test.py` 负责真实请求、同轮 session、check 后业务 retry。
- 验收必须同时包含 trigger、captcha、check、business 四层状态；只看 `/captcha/check=200` 不等于业务通过。
- 如果 `payload/plv3` 与 trace 完全相同，默认视为误复用或随机源冻结，必须排查。
- rtproxy.js 只能证明当前 Node 路径已触达的缺口；能在普通 Node 复现的 `Bind` / DOM 异常，不要误判为 rtproxy.js 专属问题。
- trace 里的长耗时、`dt` 膨胀和鼠标逐点轨迹默认是观测扰动；除非 live proof 字段证明需要，不按 trace 复制事件轨迹。
