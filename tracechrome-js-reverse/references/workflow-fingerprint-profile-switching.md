# 可切换指纹档案工作流

本工作流用于当前目标明确要求“换指纹 / 多指纹 / 指纹档案切换”，或项目已经提供多个浏览器采集 JSON、profile registry、--fingerprint / --profile 入口时。它是运行时策略，不改变任务类型；仍须先判定 signature、captcha、hybrid、full_flow 或 unknown。

TraceChrome MCP 的 `browser_start(profile=...)` 只控制浏览器追踪采集档位（如 `fast`/`full`/`http_only`），不能当作本地运行时指纹 profile JSON，也不能和本工作流的 profile selector 混用。

## 档案与证据

一个 fingerprint profile 是一套完整且不可变的运行身份，不是可任意拼装的字段表。正常模式只能使用 profile_mode=whole。

随机扰动 UA、Canvas、WebGL、screen、timezone、TLS 或 Cookie，或把其他档案的字段作为 fallback，均不得作为正常补环境路线。局部混合只能建立新的 profile_id，明确标为 profile_mode=experimental_hybrid 和 validation_status=experiment_only。它只能用于单因素 A/B 诊断，不能标记为稳定档案，也不能替代完整 profile 的验证结果。

原始浏览器采集 JSON 只对其明确采到的路径构成浏览器侧候选证据。它不自动证明当前目标请求链、因果作用、未采集字段或跨版本稳定性；新补丁仍须满足本 skill 的本地候选加匹配 TraceChrome trace 回证门槛。当前项目没有完整 TraceChrome trace 时，带采集目标、采集器版本、采集时间和真实请求结果的 profile 可作为“同等浏览器侧证据”约束其已采集字段，但不得据此猜补未采集字段。

切换前必须先有一套当前版本、当前目标的成功基线。缺少基线时先做单 profile 请求链和环境收敛，不把切换结果误判为 profile 差异。

成功基线必须是当前 scope 的完整真实请求：保存稳定入口、非敏感输入/输出摘要、关键请求/响应摘要、动态资源 hash、最终业务通过标记和时间。仅本地产参、HTTP 200、参数非空或历史曾通过均不能成为开始 profile 化、换档案或局部变异的基线。

## 采集、血缘与解释边界

raw profile 是不可变浏览器侧证据，不是可直接贴到环境对象上的补丁清单。原始 JSON 必须字节级只读保存，记录 raw_sha256、collector schema/version/source hash、采集时间、top/frame URL、浏览器构建、采集选项/样本上限和采集上下文；没有这些 provenance 的旧档案仅可作候选或诊断，不能直接作为稳定可切换 profile。

若使用 browser-fingerprint-v1 一类采集器，至少保留 schema、collectedAt、location、headers、navigator.userAgent 及当前采集脚本 hash。采集器的 headers 可能只由 navigator.languages 推导，不能替代真实 UA、UA-CH、Accept、Header 顺序、TLS 或 HTTP/2 证据；这些必须由匹配 http_packet/抓包建立独立 transport_profile。raw profile、runtime_profile 和 transport_profile 必须分文件或分层保存，禁止把 transport/session 数据回写进 raw profile。

任何派生档案必须保留 derived_from.raw_sha256、父 profile id/hash、collector schema/hash、变异原因、每个派生字段的 raw JSON pointer、创建时间和 validation_status。缺字段时只能返回 unknown_or_unobserved；不得把 undefined、null、采集异常、未采样或 JSON 序列化省略解释成浏览器真实不存在。旧档案默认 negative_evidence=false；只有采集格式显式记录 status=value/undefined/error/not_sampled 时才能审计负向证据。

profile resolver 必须按生命周期分类字段：

- identity candidates：navigator、plugins/mime、WebGL、CSS、媒体能力等。它们仍需目标读取证据才可激活。
- window/layout：window、screen、visualViewport、scroll、iframe。不得把 top window 字段复制给不同 realm。
- origin：location、DOM、storage。它们受页面/源限制，不得跨 origin replay。
- network/session：WebRTC、storage/onLine、动态资源、Cookie/token。它们不能跨 profile 或跨轮复用。
- volatile：collectedAt、Date 当前串、WebRTC SDP/candidate、AudioContext state 等。它们不是固定档案值。

环境实现只能经集中、类型化的 profile resolver 读取当前 profile，例如 fpValue、fpString、fpNumber、fpBoolean、fpArray、fpObject。任何 fallback 都必须记录缺失路径、fallback 原因和实际取值；发生 fallback 的真实轮次不得计为该 profile 的 PASS，也不能用宿主默认值掩盖档案不完整。

### 反射与跨上下文限制

ownKeys、descriptor shape、prototype、native string、错误和 iframe 数据都是受限 probe，不是完整环境真值。descriptor shape 只记录 getter/setter 是否存在或可枚举等形状时，不能推导 getter 行为、descriptor 值、函数源码或属性所在原型层级；写补丁前仍须用目标读取点和匹配 TraceChrome trace 复取。

plugins/mime 的 array-like、数字/命名索引、prototype、enumerability 和对象身份只有在目标实际触达时才需按证据保持，不能仅复制列表值。合成 DOM、detached node 和 blank iframe 是 capability probe，不是目标页面 DOM、跨域/sandbox frame 或真实嵌套导航的快照；涉及 frame 时，必须分别锚定 URL、origin、realm 和 identity relation。

采样 ownKeys/descriptors 没有明确 truncated/sample-limit provenance 时，coverage 一律为 unknown，未出现的 key 不能判为不存在。native string 空值、error message 或构造错误同样只能作候选；只有目标实际检测 Function#toString、异常外观或 receiver 行为时才按最小范围补齐。storage 的 length/keys/proto 不包含 Cookie、值或属性，绝不可被当作可恢复会话。

canvas、WebGL、media、CSS、DOM、error 和 native string 仅是 capability evidence。尤其 canvas 需分开记录绘制 recipe、文本度量等 semantic 值和 render output；data URL/prefix 只作 raw reference/诊断，不能直接注入、按字节硬对齐或由其反推目标环境。任何字段必须同时具备当前目标的读取/因果证据，才可进入补环境。

## Profile Context

可选使用 fingerprint_profiles.json 维护 registry；已有 指纹文件/*.json 或 fingerprints/*.json 时可直接使用，不强制迁移目录。无 registry 的原始 JSON 必须在运行时生成稳定 profile_id，至少基于文件 SHA-256 和显式路径。

每次真实运行在首个网络请求前解析不可变 profile_context。不记录 Cookie、token、代理凭据或完整出口地址；只记录其 hash、scope 或脱敏 label。

~~~json
{
  "schema": "fingerprint-profile-context/v1",
  "profile_id": "chrome_150_windows_amd",
  "profile_sha256": "sha256:...",
  "profile_mode": "whole",
  "source": {
    "path": "fingerprints/chrome_150_windows_amd.json",
    "target_origin": "https://target.example",
    "collector_version": "collect_target_fingerprint/v2"
  },
  "persona": {
    "browser_family": "chromium",
    "user_agent": "...",
    "user_agent_client_hints": {},
    "accept_language": "...",
    "header_profile": "chromium-document",
    "transport_persona": "chrome_compatible"
  },
  "runner_compatibility": "node_emulation",
  "state_scope_key": "sha256:...",
  "run_id": "..."
}
~~~

state_scope_key 至少绑定 profile hash、target origin、兼容 transport persona 和非敏感 route/exit label。若 profile、origin、transport family 或 route scope 改变，默认新建状态容器；只有当前目标证据明确证明可迁移时才允许复用。

## 原子切换硬约束

- test.py 是 profile resolver、HTTP session、transport 和状态 scope 的唯一 owner。它在请求前从同一 profile_context 派生 UA、Accept-Language、UA-CH、Header family、TLS/HTTP2 impersonation 和当前 runtime input。
- 一个真实运行轮次只能使用一个 profile_context。code.js、runtime/*.code.js、请求 Header、资源映射、CookieJar、storage、动态脚本和最终请求材料不得从其他 profile 借值。
- Cookie、localStorage、sessionStorage、server token、challenge state、动态脚本 URL/query/body、请求 body 和资源 cache 都属于 state_scope_key。切换 profile 后默认 fresh session、fresh storage、fresh resource acquisition；不得携带旧 profile 的 Cookie 或 token。
- 动态 JS、worker、config、iframe HTML 或 payload 必须从当前轮入口请求重新获得，并记录 URL、query hash、content hash 和角色。固定资源只可用于离线 diff / staging，不可作为跨 profile 的线上验收输入。
- 正常切换不得在已初始化的 JS realm 内修改 active profile。Node 路线每次 profile 切换必须启动独立进程，避免 global、module cache、随机、timer 或 storage 泄漏；只有同一 scope 且浏览器证据要求共享 realm 时才能复用。
- 不允许为了实现切换而新增全局 Proxy、VMP 插桩、opcode hook 或大范围 Hook。仍按本 skill 的 rtproxy.js 和外围请求边界规则定位。

## RuyiDOM 兼容性

RuyiDOM 提供真实 Gecko 宿主环境，不能把 Chrome、Edge 或 Safari JSON 当作可完整回放到 Gecko 的指纹。registry 必须标出 runner_compatibility：ruyidom_gecko、node_emulation、external_runner 或 incompatible。

只有 ruyidom_gecko profile 才能进入 RuyiDOM。RuyiDOM profile 选择控制页面身份、CookieJar、state_in/state_out、固定资源和已经证明因果作用的最小 patch；不得为匹配非 Gecko JSON 批量重写真实 window/document/navigator。不兼容 profile 必须改用对应 runner 或明确拒绝。

state_in 与 state_out 必须携带 profile_id、profile_sha256、state_scope_key 和 runner_compatibility。输入 scope 不匹配时 runner 必须拒绝或由 test.py 重新建立 fresh state，不能静默合并。

## 验证与记录

多 profile 验证应串行执行。每轮记录：

- profile_id、profile hash、profile mode、runner compatibility 和 state action（fresh / reused）
- target origin、resource URL/query/content hash、transport persona、脱敏 route label
- 请求步骤、Cookie/Storage transition 的名称和归属，不记录敏感值
- 目标产品成功信号、最终业务状态和明确 result classification

建议的通用分类为 PASS、RUNTIME_ERROR、DYNAMIC_RESOURCE_ERROR、CHALLENGE_REJECTED、TRANSPORT_ERROR、PROXY_ERROR、FINAL_BLOCK；产品文档可增加更细分类。HTTP 200、非空参数、token 存在或 body 长度单独都不能算通过，必须达到当前目标定义的服务端放行和最终业务口径。

在 补环境进展清单.md 的当前快照和目标矩阵中维护：active_profile_id、profile_sha256、profile_mode、runner_compatibility、state_scope_key、state_action、transport_binding、resource_hashes、last_verified_at 和 validation_result。恢复任务时 context 不一致必须回退到 fresh baseline，不得用历史“曾通过”代替当前轮验证。
