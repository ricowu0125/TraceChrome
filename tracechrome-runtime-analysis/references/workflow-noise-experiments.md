# 噪声与局部变异 A/B 工作流

本工作流适用于任意产品、任意任务类型中出现的局部指纹变异、canvas 像素或文本度量变异、viewport/window 变异、短期稳定性实验或 noiseMeta 一类材料。它是诊断实验，不是正常换指纹、补环境、payload 对齐或稳定交付路线。

## 状态与前置条件

正常换指纹只允许使用 profile_mode=whole 的完整档案。任何噪声或局部字段变异都必须建立新的派生 profile，并固定标记：

~~~text
profile_mode=experimental_hybrid
validation_status=experiment_only
noise_mode=experiment_only
~~~

实验只能在同一目标、当前资源版本和当前 transport scope 的 whole 父档案已经完成完整真实请求、达到最终业务通过口径后开始。父档案只曾经通过、当前控制组已死、动态资源/hash 改变、route 变化、会话范围不一致、请求面未对齐或目标风险状态不稳定时，任何变异结果均为 INCONCLUSIVE_SCOPE_CHANGED；不得归因于某个指纹字段，更不得据此补环境或进入稳定档案。

噪声不改变 trace_evidence_status，也不得启用 payload_diff_mode。它不能替代匹配 TraceChrome trace、rtproxy.js / 本地运行时 当前路径、请求面 diff 或 profile 完整性审计；密文、明文、body 长度、body hash、参数存在与 HTTP 状态仅可记录为诊断，不可用作硬对齐目标。

## 原始档案与变异清单

原始采集档案必须字节级保留、只读。每个变异从单一父档案复制为新文件，绝不覆盖 raw profile、不会把新值回写到父档案，也不会把多个历史实验的变化累积到下一次实验。

派生档案必须随附一个不可省略的 manifest，至少记录：

~~~json
{
  "schema": "fingerprint-noise-experiment/v1",
  "experiment_id": "20260717_canvas_pixels_delta1",
  "parent_profile_id": "chrome_example",
  "parent_profile_sha256": "sha256:...",
  "variant_profile_id": "chrome_example_noise_pixels_delta1",
  "variant_profile_sha256": "sha256:...",
  "profile_mode": "experimental_hybrid",
  "noise_mode": "experiment_only",
  "scope": {
    "target_origin": "https://target.example",
    "runner_compatibility": "node_emulation",
    "transport_persona": "chrome_compatible",
    "resource_hashes": {}
  },
  "mutation": {
    "semantic_category": "canvas_render_output",
    "json_pointers": ["/canvas/dataUrl"],
    "old_value_sha256": "sha256:...",
    "new_value_sha256": "sha256:...",
    "generator_id": "local_generator",
    "generator_sha256": "sha256:...",
    "generator_options": {}
  },
  "expected_read_anchor": "unconfirmed",
  "created_at": "2026-07-17T00:00:00Z"
}
~~~

实际可读明文应只在本地受控实验记录中保存，且必须能复取旧值和新值；进展清单和交付物只记录 hash、JSON pointer、范围和非敏感摘要。noiseMeta 一类元数据只用于审计，runner 不得因为它存在而静默启用字段注入。

## 语义分类与禁止混用

每次实验只改变一个已声明的语义类别。下列类别必须分开建实验、分开统计：

- canvas_text_metrics：例如 CanvasRenderingContext2D.measureText 的数值语义。
- canvas_render_output：例如按同一绘制 recipe 得到的像素输出或 data URL。
- window_viewport_layout：例如 window、screen、visualViewport、滚动或布局相关读取。
- explicit_target_surface：其它已有目标读取证据的单一表面。

不能把 measureTextWidth 和 data URL 混称为 canvas 噪声；文本度量不是像素图像输出。对 canvas_render_output，必须保留真实运行时的绘制 recipe、容器格式和必要的编码/解码有效性。若派生值使用 PNG 或其它容器，实验前要验证容器可解码且格式仍与父样本相符；这不等于将 raw data URL、前缀、像素偏移或字节长度作为目标的硬匹配基准，也不允许直接把采集到的输出注入目标逻辑。

不得做大范围随机化、随机组合多个字段、按输出长度调节噪声、把多个 profile 的字段拼装为一个样本，或把未证明会被目标读取的 canvas/WebGL/screen/Date/事件值当作优先改造对象。

## 单变量 A/B 协议

实验必须串行运行，且每一组只比较一个父档案和一个单变量派生档案：

1. 锁定 parent profile、profile_context、目标 URL/动作、资源 URL/query/content hash、transport persona、route label 与非敏感会话范围；对派生档案做 schema/完整性检查，确认除 manifest 声明路径外无变化。
2. 使用 fresh state 对父档案跑一次完整真实请求作为 preflight。未达到当前最终业务通过口径则停止，记录 CONTROL_DEAD。
3. 使用派生档案建立独立 fresh state，重新获取当前动态资源，跑一次完整真实请求。不得携带父档案的 Cookie、storage、token、challenge state 或 resource cache。
4. 再用父档案建立新的 fresh state 跑一次控制请求。推荐最小顺序为 base -> variant -> base；过程不能并发，且 route 或资源 scope 改变时整组作废。
5. 只有首尾控制均存活时，才可以分别以 fresh state 对 base 与 variant 运行 until-first-non-PASS 或预先声明的有限次数。每次都必须验证最终业务结果，而非只看本地产参、HTTP 200、body 长度或非空 token。

每一条尝试记录 experiment_id、attempt、profile/parent hash、state action、资源 hash、脱敏 route label、请求 flow、目标产品结果、最终业务状态、content type、body 长度/hash（如允许）、result class 与停止原因。通用 result class 可用 PASS、CONTROL_DEAD、VARIANT_REJECTED、INCONCLUSIVE_SCOPE_CHANGED、RUNTIME_ERROR、DYNAMIC_RESOURCE_ERROR、TRANSPORT_ERROR、FINAL_BLOCK；产品可附加更细状态。

## 结论边界

- 父控制失败时，variant 的成功或失败都不能证明字段作用。
- 父控制存活而 variant 失败时，最多记录为该 scope 的 short_lived_association，不得宣称字段根因。
- variant 短期连续通过、比父档案多/少通过几次，或 body 指标变化，也不能证明变异会稳定放行、会恢复限制或可推广到其它 profile、时间段、出口或版本。
- 只有在至少两组可复取、控制存活的同 scope 对照中，且 TraceChrome trace 与 rtproxy.js / 本地运行时 证据表明目标实际读取该表面时，才可把结果升级为待验证的因果假设；仍必须回到最小语义实现与完整请求验证。
- whole profile 的矩阵验证与稳定性验证才可形成正常可切换档案。实验档案永远不得提升为 whole，也不得作为其他 profile 的 fallback。

## 运行时限制

Node 路线每次 profile 或变异切换必须启动独立进程。RuyiDOM 只允许 ruyidom_gecko 档案；不得批量重写真实 Gecko 的 window/document/navigator，也不得把 Chrome/Edge/Safari 的局部 JSON 伪装成 Gecko 变异。RuyiDOM 中的实验只能作用于已经被目标链与 runner 证明的、自然进入页面执行的最小输入表面。

失败排查顺序保持不变：先检查完整请求链、profile 完整性、UA/UA-CH/Header/TLS family、基础 window/timezone/Date/Intl、动态资源和同轮 state，再按因果证据检查高价值指纹与反射面；payload 只能在 workflow-payload-evidence-gate.md 的 scoped_exhausted 后做 diagnostic_only，不能以噪声结果跳过该门禁。
