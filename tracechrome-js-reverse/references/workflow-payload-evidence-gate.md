# 明文/密文 Payload 证据门禁

本工作流适用于目标链路出现密文、明文数组、二进制 body、token、payload、tlbody、base64/hex/ArrayBuffer、固定样本 diff 或字段顺序差异时。它适用于所有产品和所有目标类型，不是 Kasada 专项。

Payload 的字节、长度、字段顺序、密文块、明文数组 index、hash、前缀、随机数、时间、服务端状态和动态脚本版本会共同变化。它们默认只是结果差异，不是环境项真值，也不能直接说明某个 DOM/BOM/API 需要补。

## 默认禁令

- 不得因为密文、明文数组、body 长度、token 长度、字段顺序、相邻 index 或固定样本 diff 不一致，就向 code.js、runtime、resources 或页面 patch 写入值。
- 不得逐 index、逐字节、逐字段强行对齐不透明 payload，不得硬编码目标密文/明文、随机数、时间、nonce、token、数组槽位或服务端返回。
- 不得把解密后的 payload 自动当作浏览器环境真值，也不得把它当作 VMP、opcode、WASM、Worker 或动态载荷内部插装的理由。
- 没有明确来源映射的 payload 差异只能记录为 unresolved，不能转成环境补丁、请求字段补丁或成功结论。

## 证据耗尽状态

每轮必须维护 trace_evidence_status：

~~~text
open
scoped_exhausted
stale
~~~

scoped_exhausted 只表示当前 target、账号/会话、profile scope、动态资源版本和触发动作下，已知外围证据没有再给出可验证的补环境候选；它不是“以后不再需要 trace”，也不代表跨版本稳定。

进入 scoped_exhausted 前必须全部满足：

1. 目标请求、关键前置/后续请求、当前 JS/eval/Worker/WASM/payload 资源 hash、Cookie/Storage 输入和 profile scope 已锁定；动态资源变化则状态立即变为 stale。
2. 匹配 TraceChrome trace 已覆盖当前目标请求、目标动态脚本上下文、关键 iframe/worker/message、Cookie/Storage transition 和目标环境读取面。缺失匹配 trace 只能标为 open；profile_limited_evidence 不能升级为 scoped_exhausted。
3. 本地 rtproxy.js / 本地运行时 当前路径已稳定进入目标请求边界，且按 script/site/isolate 聚合审阅了 miss、throw、reflect、has、envcall、request-call、callback、异常和未完成异步 transition。
4. 浏览器基线与 test.py 的完整请求面 diff 已闭合，或剩余差异已有明确 transport/客户端自动处理定性；不得把未对齐 Header、Cookie、body、redirect、preflight、资源顺序或会话状态归为环境问题。
5. 当前失败在同一 scope 下可复现；若目标存在随机、时间、服务端状态或动态版本变化，必须记录至少两份可比较样本，或明确为何无法重复。
6. 每个已知环境候选均已由浏览器侧证据确认、证伪或标记为当前版本不可判定；不能只因 rtproxy.js 没有 miss 就宣称耗尽。

## 允许的诊断性对比

只有 trace_evidence_status=scoped_exhausted 后，才允许设置 payload_diff_mode=diagnostic_only。此时对比的目的只能是提出下一条可验证问题，例如某个已知请求字段、环境读取、API 返回、Cookie transition 或资源版本是否与结果差异相关。

每条 payload diagnostic 必须同时记录：

- 当前 scope、样本 run id、资源 hash、请求链和重复条件
- 差异位置或结构，以及它是否可能受随机/时间/服务端状态影响
- 一个可复取的外部来源映射：目标字段或语义 -> jscall/request/rtproxy.js / 本地运行时 证据锚点 -> 浏览器侧真值
- 单变量因果实验结果和重新开启证据路线的动作，而不是直接修改环境

只有外部来源映射已经由当前目标证据确认后，才允许按正常最小闭环补对应的可观察语义。Payload diff 本身永远不是写入 patch 的证据。

已独立证明 encoding/schema/serializer/crypto/MAC 及其全部输入的协议字段可以按真实变换实现并验证；它不是不透明字节拟合的例外。精确密文或数组相等只有在 nonce、时间、随机、server seed 和版本都已证明固定时才可作为诊断，不是成功标准。

## 失败与恢复

以下任一情况必须停止 payload 对比并回到证据链：

- 动态 JS、Cookie、profile、账号/会话、触发动作、origin、资源 hash 或 transport persona 改变
- 发现未闭合的请求面差异、异步 callback、iframe/worker 上下文或 rtproxy.js 候选
- payload 差异无法映射到外部浏览器证据
- 需要进入 VMP、opcode、解释器、WASM 内部才能解释差异

进展清单必须记录：trace_evidence_status、payload_diff_mode、payload_diagnostic_scope、已审候选、未映射差异、重新开启条件和最终验证结果。没有 scoped_exhausted 的清单状态时，payload_diff_mode 必须为 disabled。
