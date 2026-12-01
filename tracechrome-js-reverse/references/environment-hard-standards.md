## 补环境硬性标准

补环境的第一阶段目标是优先生成当前目标参数、验证码凭证、reload 请求面或业务动作所需材料，不是补出完整浏览器。目标参数是否能按当前输入实时产出是推进优先级最高的工程目标；凡是目标集合相关链路实际触达且阻塞出值或验证的检测点，才按 `jscall` 定位证据和 `trace_root/` 真值证据补到可观察语义一致。

具体检测维度按 `references/environment-detection-checklist.md` 做最小验收。该清单只用于提醒检测面，不允许作为批量补环境清单、自动补环境工具或复制外部工具箱代码的依据。

目标链路出现 WebAssembly / `.wasm` / wasm-bindgen / Emscripten 时，按 `references/wasm-handling-checklist.md` 先归类加载方式、胶水层、imports/exports、memory/table、业务入口和版本材料；补环境优先落在 JS 胶水层和 importObject 需要的宿主能力上，不改 wasm 二进制，不在 wasm 内部下探针。

原型链必须按 `references/prototype-chain-template.md` 成体系验收。只写 `document.__proto__ = HTMLDocument.prototype`、只补 `constructor`、只补 `Symbol.toStringTag` 或只让 `instanceof` 过关，都不算完成。

开始补环境前必须同时具备：
- 目标参数对应的目标 JS
- 完整入参
- 生成方法
- `jscall` 定位证据
- 匹配当前目标的 `trace_root/` 真实证据

缺任何一项都不得开始补环境或改造 `code.js`。

缺口观察不是进入补环境前置条件，而是阶段 4 开始后的首轮动作。Node 补环境用 `rtwatch` / Proxy / `rt_log` 证明目标链路触达。每个具体环境项补入或固化前，仍必须由匹配当前目标、位于目标参数相关链路上的 `trace_root/` 提供真值或真实外观证据。`jscall` 和本地缺口日志只能用于定位补充，不能单独替代 `trace_root/` 真值。

目标集合边界：
- 目标集合可以是一个或多个参数、token、签名片段、加密请求片段、验证码凭证、Worker 返回值或业务动作状态
- 环境项必须能证明与目标集合的生成、校验、注入、请求组装或最终验证直接相关
- 每个环境项必须标记归属：属于某个目标、多个目标共享，还是待确认
- 待确认环境项不得直接写入交付版 `code.js` / `runtime/*.code.js`
- 目标集合外不扩张；不得为了“更像浏览器”补无关对象、无关指纹面、无关 DOM 内容、无关事件状态、无关接口或其它参数族

宿主对象源码分区硬约束：
- `code.js` / `runtime/*.code.js` 必须在 `// 目标js` 前建立固定宿主对象大区，至少包含 `window 区`、`document 区`、`location 区`、`navigator 区`、`screen 区`、`history 区`、`storage 区`、`performance 区`、`window/globalThis 绑定区`。
- 每个大区必须有 1-3 行备注，写明本区放什么、禁止放什么、证据来源；没有备注的区不能继续写补环境。
- 原型链、`constructor` 回指、`Symbol.toStringTag`、native-like `toString` 必须集中到固定模板收口区，位置在主要宿主对象区之后、`window/globalThis` 绑定区之前，遵守“只定义一次，只填充不换壳”。
- 原型链模板区必须同时处理构造器函数、`Ctor.prototype.constructor`、父级 prototype、父级构造器、实例 `Object.getPrototypeOf(instance)`、`Symbol.toStringTag` 和 native-like `toString`；不得散落在对象区、helper 区或绑定区。
- 同一个宿主对象只能有一个最终对象引用；允许在对象区使用 `document = rtwatch({ ... }, "document")` 作为唯一壳，禁止后续重建、跨区覆盖或再次赋值换壳。
- 对象区只允许填充唯一对象；基础 DOM/BOM 的真实字段、方法、getter、descriptor 必须填在 `rtwatch({ ... }, name)` 内部或该区紧邻的唯一对象上，不允许在别的区重新声明、重新赋值或换壳。
- `window`、`document`、`location`、`screen`、`history` 必须是一等大区，不能合并到“基础环境”“DOM/BOM”或 `installBaseEnvironment` 的连续赋值段里。
- `location` 只能在 `location 区` 定义和修正，`screen` 只能在 `screen 区` 定义和修正，`history` 只能在 `history 区` 定义和修正，`document` 节点/集合/方法只能在 `document 区` 定义和修正，`window` 自身字段/窗口方法/窗口事件只能在 `window 区` 定义和修正。
- `globalThis.*`、`window.*`、`self/top/parent/frames` 等别名绑定只能放在 `window/globalThis 绑定区`，不得夹在各宿主对象大区中间。
- helper、构造器工厂、复用函数和内部状态容器必须放共享 helper 区；共享 helper 区不得创建或写死具体宿主对象实例值。
- 跨区引用只能引用已定义对象，不能跨区定义真值；确需“对象定义 + 绑定区”联动时，必须拆清楚两处修改并在进展清单记录跨区原因。
- 每轮补环境 patch 默认只改一个大区；同时改多个宿主大区视为大批量补环境，除非用户明确要求整理结构，否则必须拆轮推进。

环境项完成标准不是“目标对象存在”，也不是“本地日志出现过该字段”。当 `trace_root/` 显示某个返回对象进入目标链路后，必须继续追踪该对象后续被读取或调用的属性、方法、descriptor、原型链、异常外观、父子节点关系、别名读取点和请求边界影响，并检查 `code.js` / `runtime/*.code.js` 中是否有对应实现，且语义与 trace 一致。`rt_log`、结构化导出或请求边界捕获都只是覆盖验证和排错材料；最终验收看补环境代码是否实现了 trace 中的下游读取语义。

禁止壳子式补环境：
- 不得只补 constructor、prototype、descriptor、`Symbol.toStringTag`、native-like `toString` 等外观后就视为完成
- 速度优化不能变成只补外观；只补外观、空对象、空方法、假返回对象来追求跑通，一律视为未完成
- 但上述检查不能被扩大成“先补完整浏览器”；出值前只处理当前阻塞目标产出边界的最小对象集合，出值后再按失败证据提升环境质量
- 对目标链路触达的每个对象，必须同时检查外观、内容、行为、状态、身份关系和时序语义
- 内容包括目标 JS 实际读取的字段值、索引项、数组/类数组内容、集合长度、URL、cookie/storage 状态和子对象中的实际值
- 行为包括方法入参、返回对象、getter/setter、副作用、异常类型、异常 message 和触发条件
- 身份关系包括多次读取是否返回同一对象、父子/owner/target/currentTarget/source/ports 等引用关系
- 时序语义包括写入后再读取、事件 listener 顺序、timeout/microtask 顺序、Worker message 顺序和异步回调顺序
- 顶层对象、属性子对象、方法返回对象、DOM 节点、集合对象、事件对象、Promise/回调入参对象、异常对象、Worker / SharedWorker / MessageEvent / MessagePort / Worker 内部 `self` 都适用该标准

VMP / 动态载荷覆盖标准：
- AI 可以通过单 trace 和代码形态判断 `suspected_vmp` / `confirmed_vmp`，但不能通过单 trace 排除多版本字节流或动态载荷风险
- 目标集合相关链路经过 VMP、VM-like interpreter、动态 opcode/payload、server 下发不透明 blob、base64/hex/ArrayBuffer/字节数组、eval/new Function、Worker/WASM 内执行载荷时，必须记录版本材料并标记 `version_risk`
- 单 trace 已通过只代表当前版本可用；存在多版本风险候选时，不得把环境质量标记为跨版本稳定
- 单 trace 未通过且当前 trace 无法解释失败原因时，不得继续盲补无证据环境，必须标记 `single_trace_failed_need_more_evidence`
- 只有多 trace 对照证明目标链路读取面、入口入参、事件/Worker 链、storage/cookie 状态、目标输出和最终请求验证一致，才可标记 `multi_trace_stable`

批次硬约束：
- 不允许一次性大批量补环境，也不允许把浏览器全量枚举结果一次性照搬进 `code.js`
- 为提高速度，每轮只处理当前异常、当前分支或当前请求边界直接阻塞的最小对象集合；不读无关对象库，不补无关指纹面，不做全浏览器枚举
- 当前目标值、reload 请求面或目标请求片段已经能实时输出时，立即进入请求边界或 `test.py` 验证；不得继续补无关浏览器对象来追求“更像浏览器”
- 每轮只补一批由本地缺口观察和 `trace_root/` 共同证明的明确缺口：Node 补环境看 `rtwatch` / Proxy / `rt_log`
- 当有新的环境需要补时，必须先在目标链路相关的 `trace_root/` 中找到真值、descriptor、prototype、异常外观、事件顺序或行为证据；找不到时记录缺口并暂停补该项，不得凭猜测、旧项目或单独 jscall 现象补入
- 第一批只补基础 BOM/DOM 对象存在性和目标链路已触达的基础属性，例如 `window`、`document`、`location`、`navigator`、`screen`、`history`、`localStorage`、`sessionStorage`、`performance`
- 第二批再补目标链路实际调用的方法入参、返回对象、descriptor、prototype、constructor 和 native `toString` 外观
- `canvas`、`canvas2d`、`webgl`、audio、font、plugin、mimeType 等指纹面只能在基础 BOM/DOM 已稳定，且目标链路本地缺口日志和 `trace_root/` 已证明触达时再补
- 如果计划修改同时跨越基础 BOM/DOM、canvas/WebGL 和其它指纹面，必须拆成多轮；不得一次提交成大补丁

必须关注：
- 宿主对象外观与身份：`toString` / native code 外观、二阶 `toString` 检测、constructor、原型链、descriptor、属性归属、自身属性 / 原型属性、`instanceof`、是否允许 `new`
- 宿主对象内容与状态：目标 JS 读取到的字段值、数组/类数组项、集合长度、storage/cookie 同轮状态、URL/location 内容、`navigator` / `screen` / `performance` 子对象中的具体值
- 宿主对象行为与副作用：方法入参、返回对象、getter/setter、写入后再读取、异常触发条件、返回对象继续深入读取的语义
- 子对象和返回对象：`navigator.connection`、`navigator.userAgentData`、`performance.memory`、`document.createElement(...)`、`querySelector(...)`、`canvas.getContext(...)`、`permissions.query(...)` 等不得只返回空对象
- `toString` 二阶检测：目标函数或宿主方法要检查 `target.toString()`、`Function.prototype.toString.call(target)`、`target.toString.toString()`，以及必要时的 `Function.prototype.toString.toString()`
- 反射与检测接口：目标 JS 若直接调用 `Object.getOwnPropertyDescriptor`、`Object.getPrototypeOf`、`Reflect.ownKeys`、`typeof`、`in`、`hasOwnProperty`、`Object.prototype.toString.call(x)` 等，只能按证据补目标对象本身的 descriptor、prototype 和枚举结果；不得 patch 全局 `Object` / `Reflect`，不得靠 Proxy 重 trap 兜底
- 异常与堆栈外观：`Error` / `TypeError` 的 `name`、`message`、`stack` 格式、调用栈层级、非法调用报错、是否泄漏 Node 路径或 Node 内部栈帧
- Node 特征泄漏：目标逻辑不应直接探测到不该存在的 `process`、`Buffer`、`global`、`module`、`require` 等 Node 特征
- 事件链路：目标参数相关事件必须按证据处理事件类型、顺序、时间戳、坐标/按键/触点字段、`target/currentTarget`、listener 回调、回调内状态写入和最终进入目标集合的位置；不得只构造 `{ type: 'click' }` 这类空壳事件
- Worker 与调度通信：按证据处理 `Promise`、`queueMicrotask`、`MutationObserver`、`setTimeout` / `setInterval`、事件触发顺序、`postMessage`、`Worker` / `SharedWorker`、`MessageChannel` / `MessagePort`、`MessageEvent.data/origin/source/ports`、structured clone、transferable 对象和异步回调顺序

关键检测点优先级：
- `document.all`、`iframe`/`window` 关系、`Worker`/`SharedWorker`/`MessageChannel` 通信属于高优先级检测点，`trace_root/jscall` 命中时必须优先处理
- 命中后先写专项 checklist，再补最小语义，不得把它们当普通字段顺手补入
- `MessagePort`、`Worker`、iframe `postMessage` 只能按证据建立最小通信链；禁止手写猜测式消息队列、`localDeliver`、同步假回调、伪 `source` 或伪 `ports`
- 消息链只以目标产出边界为目标：能推动当前 runtime 走到目标值、reload 请求面或请求边界即可；不得先实现完整浏览器消息系统
- `document.all` 优先走 undetectable 特殊路径，优先使用 V8 native/Node 侧 undetectable 底座；Node 层不要求完美浏览器实现，但必须按目标实际检测点尽量还原并记录覆盖范围
- `document.all` 不能默认补成 `{}`、`undefined` 或普通函数；`iframe` 不能默认补成空对象；`Worker` 通信不能默认补成同步假回调
- 原因：`document.all` 依赖 `[[IsHTMLDDA]]` 特殊语义，例如 `typeof document.all === "undefined"`、`Boolean(document.all) === false`、`document.all == null`，普通 JS 无法完整模拟
- Node/V8 路线：可用 `v8.setFlagsFromString("--allow-natives-syntax")` 后通过 `vm.runInThisContext("%GetUndetectable()")` 获取 undetectable 底座，再关闭 natives syntax；该对象只作为 `document.all` 底座
- `length`、索引、调用、`item()`、`namedItem()`、id/name 映射按当前 document 状态和 trace 证据逐项补；如果当前 Node/V8 不支持 undetectable，必须标记为非完整兼容层并说明已覆盖/未覆盖的检测点
- 涉及 iframe/window 链路时，必须区分 top window、parent window、frame window、frame document、iframe element，并按 `trace_root/jscall` 真值补 `contentWindow`、`contentDocument`、`frameElement`、`parent`、`top`、`self`、`window` 的身份关系和 SameObject 行为
- 命中这些点时，先回到对应 `references/env-objects/` 对象文档和 `domtrace/jscall` 证据，再决定是否进入正式补环境

内置对象内容语义库使用边界：
- 当某个具体 DOM/BOM/Web API 对象已确认属于目标链路并准备补入或修复时，可读取 `references/env-object-knowledge-base.md`，再按其桥接规则读取内置 `references/env-objects/` 中对应文件
- 该知识库只用于对象内容语义建模，例如内部状态、字段派生、写入和方法语义、返回对象规则、身份一致性和空壳风险
- 该知识库不得替代本文件的目标集合边界、证据门槛、批次顺序、native `toString`、VMP 禁区或最终验证规则
- 该知识库不得作为环境真实值来源；真实值、descriptor、异常外观、事件顺序和请求边界仍必须来自当前目标匹配证据

异常对照判定：
- 如果浏览器中也出现相同异常、相同位置或相同分支结果，优先视为目标逻辑的正常浏览器行为，不要把它当成缺环境盲目修
- 如果本地异常在浏览器中没有出现，或异常类型、位置、分支结果不一致，优先按缺失环境、descriptor、prototype、getter 或宿主对象差异排查
- 只有确认浏览器与本地异常不一致时，才把该异常升级为需要补环境的问题

修复顺序：
1. 先补对象存在性
2. 再补目标链路实际读取的内容、状态和最小返回对象
3. 再补方法入参、返回对象、getter/setter、副作用和异常外观
4. 再补对象身份关系、父子/owner 引用、事件 target/currentTarget、Worker message source/ports 等关联关系
5. 再补 descriptor
6. 再补原型链 / `toStringTag` / constructor
7. 再补类型与反射结果
8. 再处理每个方法的 native `toString` 保护、事件时序、Worker message 顺序、条件分支和最终值
9. 最后按证据补 `canvas`、`canvas2d`、`webgl` 等指纹面

`node_mode` 的 `rtwatch` 硬性要求：
- `rtwatch` 只用于基础 BOM/DOM 宿主对象及其直接返回对象的轻量观察，默认只代理已确认命中的基础对象，不扩散到无关对象族
- `window`、`document`、`location`、`navigator`、`screen`、`history`、`localStorage`、`sessionStorage`、`performance` 等基础宿主对象可以套 `rtwatch`，但不得把 Proxy 变成全局反射层
- 任何方法入参必须用 `rt_log` 显式打印，Proxy 不承担方法入参日志职责
- `rtwatch` 默认且交付版只保留 `get`、`set`、`has`、`ownKeys` 这类基础观察面；不得在 `assets/rtproxy.js` 或交付版 `code.js` 中沉淀 `getOwnPropertyDescriptor`、`getPrototypeOf`、`defineProperty`、`setPrototypeOf`、`apply`、`construct` 等重反射 trap
- `rtwatch` 不得递归包装返回值、普通子对象、业务对象或目标 JS 内部对象；方法返回对象只有在属于基础 DOM/BOM 且有目标链路证据时，才允许在返回点显式包装
- `assets/rtproxy.js` 可以保留 top 模板底部的宿主对象骨架；正式项目代码必须把 `window/document/location/navigator/screen/history/storage/performance` 在各自大区改成 `rtwatch({ 已确认字段和方法 }, name)` 这类唯一壳，真实值填入 `{}` 内部后再绑定
- `assets/rtproxy.js` 及其项目副本是只读代理资产；不得为了降低日志噪声修改 Proxy trap、target/receiver、返回值包装、缓存、路径、事件顺序、日志 schema、序列化或异常处理
- `rt_loginfo` 调试阶段可以打开，收敛和交付时可以关闭控制台回显；这不能改变代理行为或原始事件
- 每次 Node 运行必须覆盖生成当前轮 `proxylog.jsonl`，并完整记录 `rtwatch` 的 `get/set/has/ownKeys` 与显式 `rt_log` 事件；写入前不得抽样、过滤、去重或静默丢弃
- 日志写入后允许用独立脚本生成过滤、聚合或去重后的分析视图；分析视图不得回写、覆盖或替代原始 `proxylog.jsonl`
- `proxylog.jsonl` 写入失败必须输出控制台错误；序列化失败、循环引用、函数、Symbol、getter/setter 和 DOM-like 对象必须写入占位或结构信息，不能跳过整条日志
- `proxylog.jsonl` 只用于缺口观察和复盘，不得替代 `trace_root/` 真值证据

执行模型硬性要求：
- Proxy 只能套明确宿主对象或有证据的返回对象，不得作为全局 VM 外壳包裹目标上下文、Node global、定时器、Promise、module、require 或目标 JS 内部对象
- `setTimeout`、`setInterval`、Promise/microtask、script append/load、`document.currentScript`、iframe load 和 Worker message 的触发时机必须按目标证据最小复现；不得因为本地缺口而提前执行目标脚本
- 如果本地失败来自执行模型错误，例如全局定时器解析异常、目标脚本过早执行、`currentScript` 状态错误或 VM context 被 Proxy 污染，必须回退执行模型，不得继续补字段掩盖问题

`toString` 硬性要求：
- `Function.prototype.toString` 保护和 `fun_to_native(fn)` 底座只使用 `assets/rtproxy.js` 模板提供的实现；不得在项目代码里另写第二套 toString 保护。
- 每个补出来的方法都必须做 `toString` 保护，包括 `document.createElement`、`querySelector`、`appendChild`、`canvas.getContext`、`localStorage.getItem`、`setItem`、事件方法、storage 方法、crypto 方法等
- 方法在哪个大区定义，`fun_to_native(fn)` 就紧跟在该大区、该对象定义后面；例如 document 方法的保护留在 document 区，location 方法的保护留在 location 区，storage 方法的保护留在 storage 区
- 禁止在文件最后集中堆 `fun_to_native(...)` 大名单；禁止把 `fun_to_native(...)` 写到 `// 目标js` 之后；禁止跨区保护别的宿主对象方法
- 方法尽量使用命名函数，保证 native-like 字符串名称合理，例如 `function createElement(ele) { ... }`
- 必须检查 `fn.toString()`、`Function.prototype.toString.call(fn)`、`fn.toString.toString()` 和 `Function.prototype.toString.toString()`

VMP 禁区：
- 不允许在 VMP / VM 解释器 / opcode handler / 字节码分发层做补环境
- 不允许向 VMP 内部下探针、插日志、包 Proxy、改 handler、改字节码或改解释器执行语义
- 如果目标逻辑是 VMP，只能在 VMP 外围定位入参、返回值、环境读取、请求边界和 DOM/BOM 宿主对象，不把探针沉淀进本地 `code.js`
- 如果当前推进路线看起来必须依赖 VMP 插装、下探针或改写执行语义，必须暂停并说明缺失证据，不允许执行或绕过禁令
## `{}` 内填充硬约束

补环境时，基础 DOM/BOM 只能补在 `rtwatch({ ... }, name)` 的对象字面量内部。`{}` 不是临时空壳；如果当前轮没有证据可填，保留区头和备注即可，不要创建空壳。

禁止写法：
```js
document = rtwatch({}, "document");
document.URL = pageUrl;
document.createElement = function createElement(tag) {};
```

推荐写法：
```js
document = rtwatch({
  URL: pageUrl,
  createElement: function createElement(tag) {
    rt_log("document.createElement", tag);
  },
}, "document");
```

同一对象的 `Object.defineProperty`、`Object.setPrototypeOf`、`fun_to_native` 可以在同一区紧邻收口；不得把真实值补到 window 区、binding 区、helper 区或目标 JS 后面。
