## 补环境进展清单

`补环境进展清单.md` 是任务级状态文件，用来记录已经补了哪些环境，以及下一步准备补什么环境。它不是要求用户手写的材料；默认由执行任务的 AI 创建和维护。补环境过程采用“轮内暂存 + 闭环 checkpoint”模式，不要求每新增一个字段或方法都立即更新，但每个运行、定性、修改、验证闭环结束后都要自动同步更新。

清单只记录能指导下一步的事实，不写成长篇过程日志。

默认模板：

```md
# 补环境进展清单

## 当前阶段快照
- current_stage:
- last_completed_stage:
- resume_decision:
- rollback_reason:
- next_action:
- user_latest_intent:
- mid_task_reminders:
- stage3_user_confirmed:
- stage4_gate_ready:
- last_verified_at:
- current_env_region:
- last_env_region_edited:
- value_first_goal:
- current_value_boundary:
- current_value_status:
- env_quality_phase:
- browser_completeness_blocked:
- checkpoint_id:
- checkpoint_reason:
- checkpoint_status:
- last_checkpoint_at:
- pending_verification:
- sync_checkpoint:
- checklist_code_consistency:
- cross_region_edit:
- cross_region_reason:
- region_comment_updated:

## 已读证据/引用
- target_info.md:
- param_info.md:
- 目标.txt:
- TraceChrome trace 分区:
- http_packet:
- jscall:
- HTTP 包:
- 已读 references:
- 风控/挑战架构形态:
- 输入说明文件是否需要重读:

## 目标矩阵
| 目标 | 类型 | JS 文件 | 稳定入口 | 请求边界 | 验证口径 | 状态 |
|---|---|---|---|---|---|---|
|  |  |  |  |  |  |  |

## 目标集合边界
- 当前目标集合:
- 当前目标产出边界:
- 当前是否已出值:
- 出值后验证入口:
- 出值前禁止扩张项:
- 共享依赖:
- 待确认环境项:

## 检测证据链
| evidence_id | 分区/文件 | seq | 操作 | 对象/成员 | detect_class | 边界关系 | 状态 |
|---|---|---|---|---|---|---|---|
|  |  |  |  |  |  |  |  |

## 反射面补法决策
| evidence_id | 反射面 | 证据摘要 | patch_strategy | env_region | validation_probe | wrong_fix |
|---|---|---|---|---|---|---|
|  |  |  |  |  |  |  |

## 宿主大区结构
- code.js 是否已建立固定大区:
- 本轮修改大区:
- 是否跨区:
- 跨区原因:
- 大区备注是否已更新:
- window 区:
- document 区:
- location 区:
- navigator 区:
- screen 区:
- history 区:
- storage 区:
- performance 区:
- window/globalThis 绑定区:

## 版本覆盖矩阵
| trace | runtime_shape | version_risk | multi_trace_trigger | JS hash | eval hash | Worker hash | WASM hash | payload/blob hash | 目标集合 | 是否通过 | 读取面变化 | 结论 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
|  |  |  |  |  |  |  |  |  |  |  |  |  |

## 运行模式
- runtime_mode:
- runtime_mode 来源:

## rtproxy 项目副本
- skill 源文件路径:
- skill 源文件 hash:
- 项目副本路径:
- 项目副本 hash:
- 是否与 skill 源文件一致:
- 项目特化差异原因:
- runtime 引用路径:
- 是否存在跨目录引用 skill 代理:

## 请求面基线
- 目标请求:
- 前置请求:
- 必须保留的 headers:
- 必须保留的 cookie:
- 必须保留的 query/body:
- 由客户端自动处理的 headers 及原因:
- test.py 与抓包 diff:

## 完成性证据
- Node 当前运行命令:
- Node 当前输出摘要:
- Node 当前是否实时出值:
- 当前出值类型:
- reload / 请求边界输出:
- test.py 当前运行命令:
- test.py 当前响应摘要:
- 是否读取 trace/响应体产出目标值:
- fake_completion_risk:
- 是否使用 TraceChrome trace 目标生成值冒充当前输出:
- 是否使用 trace_root/抓包响应冒充当前成功响应:
- dry-run / real-run 状态:
- 完成结论:

## 已补环境
-

## 本轮 checkpoint
- 本轮目标:
- 本轮输入证据:
- 本轮本地现象:
- 本轮已修改环境:
- 修改依据:
- 当前产出状态:
- 验证结果:
- 下一轮只允许处理的阻塞点:
- 禁止重复项:
- 清单/代码一致性:

## 下一步准备补
-
```

每条尽量一句话；必要时把依据、写入位置或验证结果放在同一行括号里。

必须记录：
- 当前阶段快照：`current_stage`、`last_completed_stage`、`next_action`、`stage3_user_confirmed`、`stage4_gate_ready` 和最近一次验证结果；用于用户中途对话或上下文恢复后继续任务。
- checkpoint 状态：记录 `checkpoint_id`、`checkpoint_reason`、`checkpoint_status`、`last_checkpoint_at`、`pending_verification`、`sync_checkpoint` 和 `checklist_code_consistency`；用于确认清单是否已经覆盖当前代码实际进度。
- checkpoint 更新时机：完成一次 `node code.js` / `node runtime/*.code.js` 验证后，完成一次 `test.py` / dry-run 请求面验证后，当前阻塞点解决并准备切换方向前，发现判断错误需要回退前，以及本轮工作暂停、结束、交付或回复用户前。
- 轮内暂存：同一轮可以连续处理同一阻塞点关联的多个小环境缺口；不得借机扩大到无关 DOM/BOM、无关指纹面或全局环境整理。轮内暂存的所有实际修改必须在最近一次 checkpoint 汇总。
- 清单一致性：如果本轮已经修改 `code.js`、`runtime/*.code.js`、`test.py` 或项目 `assets/rtproxy.js` 引用关系，回复用户前必须更新清单；如果尚未验证，必须标记 `pending_verification`，不得让清单停留在修改前状态。
- sync checkpoint：若发现清单与 `code.js` / `runtime/*.code.js` 实际已补环境冲突，必须先写 `sync_checkpoint`，列明冲突项、以哪个文件为准、哪些项需要重新验证，然后才能继续补环境。
- 当前补环境大区：记录 `current_env_region`、`last_env_region_edited`、`cross_region_edit`、`cross_region_reason`、`region_comment_updated`；没有确定大区前不得写入 `code.js`。
- 出值优先状态：记录 `value_first_goal`、`current_value_boundary`、`current_value_status`、`env_quality_phase`、`browser_completeness_blocked`；没有出值前不得把“完整浏览器化”或无关环境质量提升写成下一步。
- 续跑判定：同一任务继续时记录 `resume_decision=continue`；因目标、runtime_mode、trace、请求链、账号/页面状态、触发动作或验证口径变化而回退时记录 `resume_decision=rollback` 和 `rollback_reason`。
- 已读证据/引用：记录已读取且仍有效的目标说明文件、trace 分区、HTTP 包、jscall 与 reference；同一任务续跑时不得重复加载这些材料，除非用户补充了新材料或当前文件发生变化。
- 中途提醒：用户在任务中途补充的注意事项必须写入 `mid_task_reminders`，例如动态 JS 必须 live 拉取、某 header 不能省略、某 token 必须同轮 fresh；这类提醒只更新清单和下一步，不触发阶段 0-3 重跑。
- 输入说明文件重读状态：记录 `目标.txt`、`target_info.md`、`param_info.md` 是否需要重读；默认续跑不重读，只有用户明确更新或清单冲突时才重读。
- 请求面基线：记录目标请求和关键前置请求的完整 headers、cookie、query、body、method、URL、redirect、preflight、会话状态和 HTTP 版本 / HTTP2 伪头映射；不得只记录动态参数或签名字段。
- 必须保留的 headers：逐项记录抓包中与目标链路相关的基础 headers、业务 headers、设备 / 风控 headers 和认证 headers，例如 `Accept`、`Accept-Language`、`User-Agent`、`Origin`、`Referer`、`Sec-Fetch-*`、`Sec-CH-UA-*`、`Content-Type`、`Authorization`、`X-*`；不得写“基础 headers 可省略”。
- 由客户端自动处理的 headers：只允许记录 `Content-Length`、部分 hop-by-hop 头、HTTP/2 伪头等确实需要客户端重算或映射的字段，并写清原因、等价行为和是否影响签名 / 风控。
- `test.py` 与抓包 diff：每轮请求联调后记录 URL、method、query、headers、cookie、body、content-type、redirect/preflight、前置请求顺序和响应摘要是否一致；请求面未对齐时不得把失败定性为补环境或签名算法错误。
- 阶段 0-3 判定的目标类型：`signature`、`captcha`、`hybrid`、`full_flow` 或 `unknown`
- 如果目标类型是 `full_flow`，记录 `full_flow_subtype`：`full_flow_captcha_chain`、`full_flow_stateful_business`、`full_flow_protocol_business`、`full_flow_guarded_send` 或 `unknown`
- 记录 `runtime_mode=node_mode`，以及来源是用户当前指令、`目标.txt` 还是本 skill 固定执行层
- 如果用户或项目材料明确要求非 Node 执行层，记录为本 skill 不适用并停止使用本清单继续推进
- 如果目标包含 WebSocket / 长连接，记录握手 URL、前置 token / 签名、auth/register/init 包、心跳、ACK、业务消息、发送/回执和重连策略
- 如果存在 `target_info.md`、`param_info.md`、`目标.txt`，记录用户声明目标；如果声明与 trace / 请求证据冲突，记录冲突和最终采用依据
- 目标矩阵：每个目标的名称、类型、JS 文件、稳定入口、请求边界、验证口径和当前状态
- 目标集合边界：当前已确认的参数、token、签名片段、加密请求片段、验证码凭证、Worker 返回值或业务动作状态
- 当前目标产出边界：记录本轮要先走到函数返回、目标参数、验证码凭证、Worker 返回值、reload 请求面、XHR/fetch 请求边界或业务请求片段；目标能出值后优先进入 `test.py` 或请求边界验证
- 出值前禁止扩张项：记录当前不允许补的完整浏览器对象、无关 DOM、无关指纹面、无关事件系统、无关 iframe/Worker 语义
- 每个环境项的目标归属：属于某个目标、多个目标共享，还是待确认；待确认环境项不得直接写入交付版 `code.js`
- 是否确认目标集合外不扩张：无关浏览器对象、无关指纹面、无关 DOM 内容、无关事件状态、无关接口或其它参数族不得补入
- 版本覆盖矩阵：每份 trace 的 `runtime_shape`、`version_risk`、`multi_trace_trigger`、目标 JS hash、eval hash、Worker hash、WASM hash、payload/blob hash、目标集合、是否通过、读取面变化和覆盖结论
- `runtime_shape` 只能记录为 `normal_js`、`suspected_vmp`、`confirmed_vmp`、`wasm_runtime`、`worker_runtime` 或 `unknown`
- `version_risk` 只能记录为 `unknown`、`candidate`、`multi_trace_confirmed_stable` 或 `multi_trace_confirmed_divergent`
- `multi_trace_trigger` 只能记录为 `none`、`single_trace_passed_quality_check` 或 `single_trace_failed_need_more_evidence`
- 单 trace 通过时只能记录当前版本通过；存在 VMP / VM-like runtime / 动态执行载荷 / 不透明 payload / Worker/WASM 执行载荷风险候选时，必须标记是否需要 `single_trace_passed_quality_check`
- 单 trace 未通过且当前 trace 无法解释失败原因或证据不足时，必须标记 `single_trace_failed_need_more_evidence`，不得继续盲补无证据环境
- 多 trace 覆盖结论：`single_trace_current_version_passed`、`multi_trace_stable`、`multi_trace_divergent` 或 `insufficient_trace_coverage`
- 多 `runtime/*.code.js` 项目中，每个 runtime 文件负责的参数族、验证码链或加密链；不得只写“多个 code.js”
- 验证码任务必须记录触发点：登录 / 翻页 / 搜索 / 下单 / 详情 / 其它业务动作
- 验证码任务必须记录初始化接口、题面接口、提交校验接口、通过凭证字段、凭证注入位置和最终业务验证请求
- 业务中途验证码必须记录原业务请求、拦截响应、校验后回放的业务请求，以及最终是否恢复正常业务数据
- 混合链必须记录验证码凭证是否 fresh、是否同轮注入签名前材料、签名 / 加密是否覆盖该凭证
- 观测到的风控/挑战架构形态（如多段 WAF/跨域 iframe/两段 Cookie/签名 SDK/交互验证码/WS）与对应多层验收口径；没有特殊风控时写明“常规签名/业务接口”
- 阶段 4 门禁是否满足：目标 JS、完整入参、生成方法、`jscall` 定位证据、匹配 `trace_root/` 真实证据；`rtwatch` / Proxy / `rt_log` 观察是阶段 4 首轮动作，不是进入门禁
- 阶段 4.0 检测证据链：正式修改 `code.js` 前必须记录目标链路相关 evidence cards；每条至少包含 `evidence_id`、trace 分区/文件、`seq`、操作、对象/成员、`detect_class`、目标边界关系、补法策略和状态。
- 每个新增环境项必须引用 `evidence_id`；没有 `evidence_id` 的项只能写入 `待确认环境项` 或 `candidate_gap`，不得写入交付版 `code.js` / `runtime/*.code.js`。
- `detect_class` 只能使用阶段 4.0 定义的分类，例如 `direct_property_read`、`descriptor_check`、`ownkeys_enumeration`、`prototype_chain_check`、`native_tostring_check`、`object_tostringtag_check`、`realm_identity_check`、`async_event_check` 等；不要写“环境检测”这类不可执行的泛化描述。
- `反射面补法决策` 必须记录 descriptor、prototype、ownKeys、Symbol、native `toString`、`Object.prototype.toString`、getter/setter、iframe realm 等反射面的证据摘要、补法、验证 probe 和禁止采用的错误补法。
- 如果目标参数由动态 JS 生成，必须记录当前可验证 JS 是否已固定到本地 `code.js`、是否能加载到稳定入口或稳定复现首个缺环境点
- 阶段 4 开始后，必须记录本地缺口观察结果：记录 `rtwatch` / Proxy / `rt_log` 首轮观察到的对象、属性、方法入参或反射面
- 阶段 4 开始后，必须记录当前轮 `proxylog.jsonl` 路径、是否由本轮运行覆盖生成、是否出现写入失败
- Node 补环境开始前必须记录 `rtproxy 项目副本`：skill 源文件路径、项目副本路径、两者 hash、是否一致、差异原因和每个 runtime 的实际引用路径；如果 runtime 直接引用 skill 目录代理，必须先改为项目相对路径，不得继续验收。
- 当前 `trace_root/` 可用分区：`index/http_packet`、`jscall`、`cookie`、`storage`、`domtrace`、`descriptor`、`event`、`eval`、`wasm`、`exception`、`profile`；不可用分区也要记录缺口
- 当前补环境批次：基础 BOM/DOM、方法入参与返回对象、descriptor/prototype/toString、canvas/canvas2d、webgl 或其它指纹面；必须写明是否跨批次，禁止一次性大批量补环境
- 当前补环境批次必须服务于目标出值或当前验证失败原因；如果 Node 已实时输出目标值、reload 请求面或目标请求片段，下一步默认进入请求验证，不继续扩张环境质量
- 宿主大区结构：确认 `code.js` / `runtime/*.code.js` 是否已建立固定大区；本轮环境项落在哪个大区；是否跨区；跨区原因；对应大区备注是否已更新
- `window`、`document`、`location`、`navigator`、`screen`、`history`、`storage`、`performance` 和 `window/globalThis 绑定区` 的当前状态；不得只写“基础环境已补”
- 已套 `rtwatch` 的对象，例如 `window`、`document`、`navigator.connection`
- 当前轮 `proxylog.jsonl` 中已记录的关键事件类型，例如 `get`、`set`、`has`、`ownKeys`、`getOwnPropertyDescriptor`、`getPrototypeOf`、`call`、`return`、`throw`、`rt_log`
- 新增补入的每个环境项对应的目标链路相关 `trace_root/` 真值位置；没有 `trace_root/` 真值的环境项不得标记为已补
- 新增补入的每个环境项对应的 `evidence_id`、`detect_class` 和 `patch_strategy`；如果只是本地 proxylog 吐出的缺口，必须标记 `candidate_gap` 并等待 trace 证据确认
- 新增补入的每个对象是否已覆盖外观、内容、行为、状态、身份关系和时序语义；不能只记录 native-like `toString`、constructor、prototype 或 descriptor
- 对象内容证据：字段值、索引项、数组/类数组内容、集合长度、URL、cookie/storage 状态和子对象实际值
- 对象行为证据：方法入参、返回对象、getter/setter、副作用、异常类型、异常 message 和触发条件
- 对象身份关系证据：多次读取是否同一对象、父子/owner/target/currentTarget/source/ports 等引用关系
- 已用 `rt_log` 打印入参的方法，例如 `document.createElement`、`canvas.getContext`
- 已使用 `fun_to_native` 或自写 native `toString` 保护的函数；每个补环境方法都必须列入或确认已保护
- 是否确认 `code.js` 结构符合 Node 补环境要求：保持 `rtproxy.js` 格式顺序，目标 JS 位于宿主对象、`rtwatch` 和 `toString` 保护之后
- 是否确认 runtime 和 `test.py` 没有读取 `trace_root/`、`http_packet`、旧响应体、请求基线文件或 trace 中目标生成值来产出参数、token、签名、密文、`captchaBody`、验证码通过凭证或业务成功响应
- 完成性证据必须记录当前 Node 输出和当前 `test.py` 响应；trace 中的目标生成值、通过响应或业务响应只能记录为证据基线，不得写成完成证明。
- 一旦发现使用 `TraceChrome trace` 目标生成值或响应结果冒充当前生成/当前成功，必须记录 `fake_completion_risk=true`，完成结论写未完成，并回到本地实时生成和当前请求验证。
- 是否确认没有 VMP 探针、VMP 插装、VM tracer、opcode hook 或解释器 proxy 残留
- 是否确认基础 BOM/DOM 已先于 canvas/WebGL 等指纹面补齐并验证
- 环境真值对应的目标链路相关 `trace_root/` 证据位置；`jscall` 只记录定位证据位置，不能替代环境真值
- descriptor / ownKeys / prototype / constructor / toStringTag 对应的 `descriptor/` 证据位置
- Function native 外观对应的 `domtrace` 中 `Function.prototype.toString` 证据位置；对象 class/tag 外观对应的 `domtrace` 中 `Object.prototype.toString` 证据位置；两者必须分开记录
- 事件顺序、listener、timeout、验证码行为回调对应的 `event/` 证据位置
- 目标参数相关事件链路：事件类型、顺序、时间戳、坐标/按键/触点字段、`target/currentTarget`、listener 回调、回调内状态写入和最终进入目标集合的位置
- Worker / SharedWorker / MessageChannel / MessagePort 相关链路：Worker 脚本来源、脚本 hash、初始化入参、主线程消息、Worker 返回消息、`MessageEvent.data/origin/source/ports`、structured clone / transferable 语义、异步顺序和最终进入目标集合的位置
- Worker / MessagePort / iframe postMessage 禁止猜测式队列：如果缺少消息顺序、source、ports 或异步派发证据，记录缺口并暂停该项，不得用同步假回调、`localDeliver` 或伪端口关系写入交付版
- 执行模型风险：记录是否存在全局 Proxy 外壳、timer/Promise/VM context 污染、`currentScript` 过早执行、script append/load 时机错误或 iframe runtime 过早初始化；命中时必须回退执行模型，不得继续补字段
- cookie/storage 同轮状态、token、fp、cache 对应的 `cookie/`、`storage/` 证据位置
- 动态 JS 固定来源对应的 `eval/` 文件；WASM 外围来源对应的 `wasm/` 元数据或 wasm 文件
- 如果读取了 `exception/`，必须记录 `trace_exception_process_<pid>` 文件、异常 message、file/line/column、stack 是否与本地 Node 异常一致
- 如果读取了 `profile/`，必须记录读取原因、具体文件、解析方式；不得只写“读取 profile”
- 下一轮准备补的具体对象、属性、方法、对象内容、状态、身份关系、事件语义、Worker 消息语义或反射面
