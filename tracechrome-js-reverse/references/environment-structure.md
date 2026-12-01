## code.js 推荐结构

本 skill 只支持 `node_mode`。正式补环境时，`code.js` / `runtime/*.code.js` 必须使用 `assets/rtproxy.js` 作为默认底座。目标 JS 只能放在 `// 目标js` 分界之后，补环境宿主对象、`rtwatch` 包装、方法入参日志和 `toString` 保护必须在目标 JS 之前完成。

`code.js` / `runtime/*.code.js` 必须遵守“目标集合相关、链路内语义完整”原则：
- 只补与当前目标集合的生成、校验、注入、请求组装或最终验证直接相关的环境
- 目标集合外不扩张；无关浏览器对象、无关指纹面、无关 DOM 内容、无关事件状态、无关接口或其它参数族不得写入交付版补环境
- 目标链路内不补空壳；顶层对象、属性子对象、方法返回对象、DOM 节点、集合对象、事件对象、Promise/回调对象、异常对象和 Worker 相关对象，都必须按证据补齐外观、内容、行为、状态、身份关系和时序语义
- native-like `toString`、constructor、prototype 和 descriptor 只是外观层，不足以说明对象补完

单目标项目继续默认使用 `code.js`。如果同一任务存在多个签名、多个验证码、多个加密链或多个 JS runtime，允许使用 `runtime/*.code.js` 拆分。每个 runtime 文件必须遵守“rtproxy 底座 → 宿主对象补环境 → `// 目标js` → 目标逻辑 → 稳定入口”的顺序。

推荐多 runtime 结构：

```text
任务目录/
├─ code.js                    # 单目标默认入口，或多目标聚合/兼容入口
├─ runtime/                   # 可选，多目标项目使用
│  ├─ captcha_xxx.code.js
│  ├─ sign_xxx.code.js
│  ├─ encrypt_xxx.code.js
│  └─ fingerprint_xxx.code.js
├─ test.py                    # 唯一真实请求编排层
├─ param_info.md
└─ 补环境进展清单.md
```

推荐顺序：

```text
1. assets/rtproxy.js 底座：rt_log、proxylog.jsonl、rtwatch(get/set/has/ownKeys)、fun_to_native
2. 共享 helper / 构造器工厂，不放实例值
3. 按固定大区用 `rtwatch({ ... }, name)` 只定义一次 window/document/location/navigator/screen/history/storage/performance
4. 每个补环境方法的 `rt_log` 入参打印，并在同一大区紧跟 `fun_to_native` 保护
5. 构造器 / 原型链 / native 外观模板区统一修正 prototype、constructor、toStringTag
6. window/globalThis 绑定区，按目标链路套基础宿主对象 rtwatch
7. 对象内容、状态、副作用、身份关系和事件/Worker 时序语义修正
8. canvas/canvas2d/webgl 等指纹面只在基础 BOM/DOM 稳定且证据命中后分批补
9. // 目标js
10. 目标原始逻辑
11. 稳定导出入口 get_参数名(input)
12. Node CLI / module.exports / test.py 桥接入口
```

## 构造器 / 原型链 / native 外观模板区

该区作为收口区，放在主要 BOM/DOM/宿主对象区之后、`window/globalThis` 绑定区之前。该区只放稳定的构造器骨架、prototype 继承、constructor 回指、`Symbol.toStringTag` 和 native-like `toString` 模板。具体层级、实例绑定、构造器回指和验收断言必须按 `references/prototype-chain-template.md` 执行。

硬约束：
- 只定义一次，只填充不换壳。
- 只做骨架，不写具体实例值。
- 只放可复用继承关系，不把 `document/location/navigator/screen/history/storage/performance` 的真实值塞进来。
- 具体实例只在对应宿主对象区用 `rtwatch({ ... }, name)` 创建一次，真实字段和方法填在该对象字面量内部或该区紧邻的唯一对象上。
- `document.__proto__ === HTMLDocument.prototype` 这类语义应由模板区统一约束，具体实现用 `Object.setPrototypeOf(document, HTMLDocument.prototype)` 落地。
- `HTMLDocument -> Document -> Node -> EventTarget`、`HTMLElement -> Element -> Node -> EventTarget` 等核心链必须在模板区成体系落地；具体 HTML*Element 类型按目标链路证据增量补。
- 构造器静态继承、prototype 继承、`prototype.constructor` 回指、实例 `Object.getPrototypeOf(instance)` 四件事必须一起处理，不允许只补其中一项。

写入顺序必须固定：
1. 先写 `rtproxy` 底座和共享 helper。
2. 再写各宿主对象区，先落对象和值。
3. 再写构造器 / 原型链 / native 外观模板区，统一收口 prototype、constructor 和 tag。
4. 再写 `window/globalThis` 绑定区。
5. 最后才是 `// 目标js`。

禁止写法：
- 先空壳，后面另起一段重建同一个对象。
- 先在绑定区写真实值，再回头去对象区补语义。
- 把模板、实例、绑定、目标逻辑混进同一段。

## 宿主对象大区硬约束

`code.js` / `runtime/*.code.js` 在 `// 目标js` 之前必须采用固定大区。每个大区必须保留区头，并在区头下写 1-3 行备注，说明本区负责什么、禁止放什么、证据来源来自哪个 `trace_root/` 分区或 `jscall` 定位。空区也要保留备注，不得因为暂时没有补内容就删除。

补环境骨架顺序必须固定为：
1. `rtproxy` 底座
2. 共享 helper
3. 各宿主对象区
4. 构造器 / 原型链 / native 外观收口区
5. `window/globalThis` 绑定区
6. `// 目标js`

骨架原则只有一条：同一个宿主对象只定义一次，只填充不换壳。基础 DOM/BOM 对象采用 `document = rtwatch({ ... }, "document")` 这类格式时，所有真实字段、方法、getter、descriptor 都填在 `{ ... }` 内部或该区紧邻的唯一对象上，不允许后面再重新建壳覆盖。

必选大区顺序：

```js
// ===== 00 rtproxy 底座 / 日志 / toString 保护 =====
// 放 rt_log、proxylog.jsonl 初始化、rtwatch、fun_to_native、native toString 保护。
// 不放具体宿主对象真值；日志只用于缺口观察，补入值仍以 TraceChrome trace 为准。

// ===== 01 共享 helper / 构造器工厂（不放实例值） =====
// 放 protect、makeElement、makeStorage、构造器/工厂函数等复用代码。
// 不创建 window/document/location/screen/history 等具体实例，不写死宿主对象真值。

// ===== 02 window 区 =====
// 放 window 自身属性、方法、事件和尺寸类字段。
// 不定义 document/location/screen/history 顶层对象，不做 globalThis 绑定。

// ===== 03 document 区 =====
// 放 document 对象、DOM 节点/集合、document 方法和 document 返回对象。
// 不放 location/screen/history 顶层值，不做 window/globalThis 绑定。

// ===== 04 location 区 =====
// 只放 location 的 URL 字段、跳转方法、toString 和相关 descriptor/prototype。
// 不把 location 值散落到 window/document/globalThis 绑定之外的位置。

// ===== 05 navigator 区 =====
// 放 navigator 字段、子对象和 navigator 方法返回对象。
// 不提前批量补无关指纹面；目标链路未触达的 device/plugin/mimeType 不写入。

// ===== 06 screen 区 =====
// 只放 screen 尺寸、颜色深度、orientation 等 screen 语义。
// 不把 screen 值混进 window 区或 navigator 区。

// ===== 07 history 区 =====
// 只放 history.length/state 和 back/forward/go/pushState/replaceState 等方法。
// 不把路由、location 或业务状态混进 history 区。

// ===== 08 storage 区 =====
// 放 localStorage/sessionStorage/cookie 同轮状态和 storage 方法。
// 不把业务参数缓存、token 派生逻辑或无证据 storage 值混进来。

// ===== 09 performance 区 =====
// 放 performance.now/timeOrigin/timing/memory/entry 等目标链路触达语义。
// 不把随机时间修正、签名时间戳生成逻辑写进 performance 区。

// ===== 10 事件 / Worker / 异步区 =====
// 放 Event、addEventListener、MessageChannel、Worker、Promise/timeout 时序语义。
// 不把验证码行为轨迹或业务自动化流程写成最终实现。

// ===== 11 canvas / WebGL / audio 指纹区 =====
// 只在基础 BOM/DOM 稳定且证据命中后补 canvas、webgl、audio 等指纹面。
// 不提前批量照搬全量指纹对象。

// ===== 12 network / fetch / XHR / URL / Blob 区 =====
// 放 fetch、XMLHttpRequest、URL、Blob、Request/Response/Headers 等请求组装相关语义。
// 真实请求仍由 test.py 负责，本区不替代 test.py。

// ===== 13 window/globalThis 绑定区 =====
// 只放 globalThis.*、window.*、self/top/parent/frames 等指向已定义对象的绑定。
// 不在本区新建宿主对象真值，不把绑定语句散落到其它大区。

// ===== 14 目标 JS =====
// 目标js

// ===== 15 稳定入口 =====
// 放 get_xxx(input)、module.exports、CLI JSON 桥接。
// 不在入口里继续补宿主对象。
```

落位规则：
- `window`、`document`、`location`、`navigator`、`screen`、`history` 是一级大区，不能合并成一个“基础环境”段。
- `location` 值只在 `location 区` 定义；`screen` 值只在 `screen 区` 定义；`history` 值只在 `history 区` 定义；`document` 节点、集合和方法只在 `document 区` 定义；`window` 自身字段、窗口方法和窗口事件只在 `window 区` 定义。
- helper / 工厂函数只放共享 helper 区；如果 helper 内需要引用 `location`、`navigator`、`window`，只能引用已定义对象，不得在 helper 区创建或写死这些对象的真值。
- 跨区引用允许，跨区定义不允许。例如 iframe 的 `contentWindow.location` 可以引用 `location`，但若要补 iframe 自己的 location 对象，必须在 `document 区` 的 iframe 子段写明证据和身份关系。
- `globalThis.location = location`、`globalThis.document = document`、`window._xxx = ...` 等绑定语句只能放在 `window/globalThis 绑定区`；不得夹在 `location 区`、`document 区` 或 `screen 区` 中间。
- 如果使用 `installBaseEnvironment(input)` 统一初始化，也必须在函数内部按同一套大区拆分，或拆成 `installLocation(input)`、`installDocument(input)` 等区级函数；不得把多个宿主对象连续堆在一个无备注的大函数中。
- 每次补环境 patch 默认只改一个大区；确实需要“对象定义 + 绑定区”联动时，必须在进展清单记录跨区原因。

## code.js 层级结构图

真实请求始终由 `test.py` 负责，`canvas` / `webgl` 等指纹面只能在基础 BOM/DOM 稳定且证据命中后分批补。

```text
code.js
├─ 1. rtproxy 观察与保护层
│  ├─ rt_loginfo / rt_log
│  ├─ proxylog.jsonl 固定覆盖写入
│  ├─ rtwatch(obj, name)
│  └─ Function.prototype.toString 保护 / fun_to_native
│
├─ 2. 全局宿主环境层
│  ├─ window / globalThis / self / top 的最终绑定
│  ├─ setTimeout / setInterval / clearTimeout / clearInterval
│  ├─ open / Image
│  ├─ Request / Headers / URL / URLSearchParams
│  ├─ XMLHttpRequest / fetch 只补目标 JS 读取或请求组装所需可观察语义
│  └─ Node 特征清理
│
├─ 3. DOM/BOM 对象层
│  ├─ document
│  ├─ location
│  ├─ navigator
│  ├─ screen
│  ├─ history
│  ├─ localStorage / sessionStorage
│  ├─ performance
│  └─ 目标链路实际触达的子对象和返回对象
│
├─ 4. 事件 / Worker / 异步层
│  ├─ addEventListener / removeEventListener / dispatchEvent
│  ├─ Event / MouseEvent / TouchEvent / KeyboardEvent / MessageEvent
│  ├─ Promise / queueMicrotask / MutationObserver
│  ├─ Worker / SharedWorker / MessageChannel / MessagePort
│  └─ 按 trace 证据还原 listener 顺序、回调入参、source/ports 和时序状态
│
├─ 5. 指纹面
│  ├─ canvas / canvas2d
│  ├─ webgl
│  ├─ audio
│  ├─ font / css / layout
│  └─ plugin / mimeType / permissions / device
│
├─ 6. // 目标js
│
└─ 7. 稳定入口
   ├─ get_xxx(input)
   ├─ module.exports
   └─ CLI JSON 输入输出桥接
```

## 多入口命名

入口命名必须可读、稳定、和参数语义绑定：
- `get_h5st(input)`
- `get_a_bogus(input)`
- `get_black_box(input)`
- `get_sensor_data(input)`
- `get_vt(input)`
- `get_ticket(input)`
- `get_encrypt_payload(input)`
- `get_ws_frame(input)`

多目标项目中，每个 `runtime/*.code.js` 必须只负责一个参数族、验证码链、加密链或指纹链。`test.py` 负责编排调用顺序和真实请求，不允许 runtime 文件之间隐式互调；确实依赖时必须在 `param_info.md` 和进展清单记录依赖关系。

## rtproxy 放置位置

默认将 `assets/rtproxy.js` 作为随 skill 打包的只读代理资产。目标项目只允许复制并引用项目内副本：

1. 直接把 `rtproxy.js` 复制到项目，在 `code.js` 顶部引用项目内副本
2. 如果历史项目已经内联代理，必须先记录为代理资产差异；不得为了降噪继续改写、拆分或简化内联代码

不允许凭记忆手写简化版 proxy 骨架，也不允许为了降低日志噪声改变代理形态。复制后必须保留以下能力：
- `rt_loginfo` / `rt_log`
- `proxylog.jsonl` 固定代理事件日志；每次运行覆盖上一份，不默认创建多份历史日志
- `rtwatch(obj, name)` 只用于基础 BOM/DOM 宿主对象及其直接返回对象的轻量观察；默认只保留 `get`、`set`、`has` 这类基础面，方法入参必须由 `rt_log` 显式打印
- `fun_to_native(fn)`
- `Function.prototype.toString` 保护

`assets/rtproxy.js` 不允许做的事：
- 不得修改 Proxy trap、target/receiver、返回值包装、缓存、路径、事件顺序、日志 schema、序列化或异常处理来降低日志噪声
- 不创建 `window/document/location/navigator/screen/history/storage/performance` 等宿主对象
- top 代理模板底部可以保留已包装的宿主对象骨架；正式补环境代码必须在对象区写成 `document = rtwatch({ 已确认字段和方法 }, "document")`，并在这个唯一对象内部填充，不得后面换壳
- 不递归包装返回值或普通子对象
- 不默认启用 `getOwnPropertyDescriptor/getPrototypeOf/defineProperty/setPrototypeOf/apply/construct` 等重 trap

`proxylog.jsonl` 规则：
- 默认写入当前工作目录的 `proxylog.jsonl`，可用 `PROXYLOG_PATH` 指定固定文件名
- 启动时覆盖清空上一份，本轮按 JSONL 追加写入
- 写入前不得抽样、过滤、去重或静默丢弃 `rtwatch` / Proxy trap / `rt_log` 事件；写入后允许用独立分析层生成降噪视图
- 序列化失败、循环引用、函数、Symbol、getter/setter、DOM-like 对象等必须写入占位和结构信息，不能跳过整条日志
- 该文件只用于当前轮缺口观察，不替代 `trace_root/` 真值证据

## Node 宿主对象包装与落位

宿主对象必须在对应大区内用对象字面量创建唯一壳，并按目标链路分批填充。包装只覆盖基础 BOM/DOM 宿主对象，以及已证明进入目标链路继续读取的直接返回对象：

```js
// document 区：真实字段和方法只填在这个对象字面量内部
document = rtwatch({
  URL: pageUrl,
  createElement: function createElement(tag) {
    rt_log("document.createElement", tag);
    // ...
  },
}, "document");

fun_to_native(document.createElement);

// location 区：URL 语义只填在这个对象字面量内部
location = rtwatch({
  href: pageUrl,
  origin: pageOrigin,
  toString: function toString() {
    return this.href;
  },
}, "location");

fun_to_native(location.toString);

// window/globalThis 绑定区：只做别名绑定，不新建宿主对象
window.document = document;
globalThis.document = document;
```

不得把上面这些实例赋值集中堆在一个无分区的 `installBaseEnvironment()` 中。对象实例、方法、descriptor/prototype 修正、返回对象和入参日志都要落在对应大区；只有最终别名绑定放到 `window/globalThis 绑定区`。一旦写出 `document = rtwatch({ ... }, "document")`，后续只能继续填充这个对象，不得再次 `document = ...`。

方法返回对象不默认继续包装。只有满足“基础 DOM/BOM 直接返回对象 + 目标链路继续读取 + trace_root/jscall 有证据”三个条件，才在返回点显式包装，例如：
- `document.createElement(...)`
- `document.querySelector(...)`
- `document.getElementsByTagName(...)`
- `navigator.connection`
- `navigator.userAgentData`
- `performance.memory`
- `canvas.getContext('2d')`
- `canvas.getContext('webgl')`
- `permissions.query(...)`
- `Worker` / `MessageChannel` 返回对象

## 事件与 Worker 结构

事件和 Worker 相关对象只能按目标链路证据补：
- listener 注册顺序、触发顺序、回调入参和返回副作用必须来自匹配当前目标的 `trace_root/`
- 事件对象必须按证据补 `type`、`target`、`currentTarget`、`timeStamp`、坐标、按键、触点、`isTrusted` 外观、`preventDefault` / `stopPropagation` 行为
- `postMessage`、`MessageEvent.data`、`origin`、`source`、`ports`、transferable 对象和 structured clone 必须按 trace 证据收敛
- 异步时序必须按 `event/`、`jscall` 调用栈和请求边界确认，不得只靠本地能跑通

专项重点：
- `document.all`、`iframe` / `window` 关系、`Worker` / `SharedWorker` / `MessageChannel` 通信是高优先级检测点，`trace_root/jscall` 命中时先处理它们
- `iframe.contentWindow`、`iframe.contentDocument`、`frameElement`、`window.parent`、`window.top`、`window.self` 等不是说明项，必须分清 top window、parent window、frame window、frame document、iframe element 的对象身份和引用关系；涉及目标链路时按 `trace_root/jscall` 真值补齐并交付
- `document.all` 优先走 V8/native undetectable 特殊路径，Node 层不要求完美浏览器实现，但不能直接补成普通对象、`Proxy`、getter、`valueOf` 或 `Symbol.toPrimitive` 兼容层；实现后不得再套普通 `rtwatch`
- `Worker` 不能只做同步假回调；`iframe` 不能只返回一个空壳 window
- 命中这些点时，先读对应 `references/env-objects/` 文档，再决定是否进入正式补环境

`document.all` 最小底座路线：

```js
const v8 = require("v8");
const vm = require("vm");

v8.setFlagsFromString("--allow-natives-syntax");
const documentAll = vm.runInThisContext("%GetUndetectable()");
v8.setFlagsFromString("--no-allow-natives-syntax");
```

该对象只解决 `[[IsHTMLDDA]]` / undetectable 底座问题；`length`、索引、调用、`item()`、`namedItem()` 按目标实际检测点、当前 document 状态和 trace 证据尽量还原，并记录已覆盖/未覆盖范围。

## 方法入参日志

每个目标链路内的方法必须显式打印入参，不能只依赖属性 `get` 日志；方法定义后必须在同一大区紧跟 `fun_to_native`：

```js
// document 区
document = rtwatch({
  createElement: function createElement(ele) {
    rt_log("document.createElement", ele);
    // ...
  },
}, "document");

fun_to_native(document.createElement);
```

入参日志用于定位缺口，不是真值来源。准备写入的环境值、descriptor、prototype、异常外观、方法返回对象和事件时序仍必须回到匹配当前目标的 `trace_root/` 查证。

## native toString 保护

`Function.prototype.toString` 保护和 `fun_to_native(fn)` 底座直接使用 `assets/rtproxy.js` 模板。每个补出的浏览器宿主方法、构造器和 native-like 函数都必须做 `toString` 保护；方法在哪个大区定义，`fun_to_native(fn)` 就紧跟在同一个大区、同一个对象定义后面。

禁止：
- 文件末尾统一堆一个无分区的 `fun_to_native(...)` 大名单
- 在 `// 目标js` 之后补 `toString` 保护
- 在 document 区保护 location/navigator/storage 等其它大区的方法

允许：
- 构造器和原型链方法在“构造器 / 原型链 / native 外观模板区”统一收口保护
- getter/setter 函数在定义 descriptor 的同一区紧跟保护

必须覆盖：
- `fn.toString()`
- `Function.prototype.toString.call(fn)`
- `fn.toString.toString()`
- `Function.prototype.toString.toString()`

方法尽量使用命名函数，保证 native-like 字符串名称合理。

## VMP 禁区

目标 JS、VMP 或混淆逻辑应保持语义不被探针污染：
- 不得把补环境代码插进 `// 目标js` 后面的目标逻辑内部
- 不得在 VMP / VM 解释器 / opcode handler / 字节码分发层做补环境
- 不得向 VMP 内部下探针、插日志、加 Proxy、改 handler、改 opcode、改字节码或改解释器执行语义
- 如果推进路线必须依赖 VMP 插装才能继续，停止该路线，回到外围 `jscall`、`trace_root/`、`rtwatch` 和 `rt_log` 证据

## 稳定入口

交付版必须提供稳定入口：

```js
function get_xxx(input) {
  // normalize input
  // call target function
  // return structured result
}

module.exports = { get_xxx };

if (require.main === module) {
  const input = JSON.parse(process.argv[2] || "{}");
  process.stdout.write(JSON.stringify(get_xxx(input)));
}
```

入口规则：
- 入参结构必须记录到 `param_info.md`
- 输出必须是结构化 JSON，不依赖交互式控制台
- `test.py` 必须调用稳定入口并负责真实请求验证
- 交付前可以关闭控制台高噪声回显，保留可按开关启用的排错日志；不得修改代理形态或原始日志事件来降噪
## 对象字面量填充硬规则

基础 DOM/BOM 宿主对象必须在对应大区内用对象字面量一次性创建并包进 `rtwatch`：

```js
document = rtwatch({
  URL: pageUrl,
  createElement: function createElement(tag) {
    rt_log("document.createElement", tag);
    // ...
  },
}, "document");
```

规则：
- `{ ... }` 是正式补环境位置，不是空壳占位；真实字段、方法、getter/setter、descriptor 辅助定义必须优先填在这个对象字面量内部。
- 不允许先写 `document = rtwatch({}, "document")`，再在后面其他区散落 `document.URL = ...`、`document.createElement = ...` 这类真实补值。
- 同一个宿主对象只允许一次最终赋值；后续只能在同一区紧邻位置对同一个对象做 `Object.defineProperty`、`Object.setPrototypeOf`、`fun_to_native` 等收口动作，不能跨区换壳。
- `window/globalThis` 绑定区只做别名绑定，例如 `window.document = document`、`globalThis.document = document`；不在绑定区新建或补真实字段。
- 代理模板里的 `document = rtwatch({}, "document")` 只能作为老模板形态参考；正式交付代码必须改成 `rtwatch({ 已确认字段和方法 }, "document")`。
