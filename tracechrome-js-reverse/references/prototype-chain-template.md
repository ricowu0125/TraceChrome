## 原型链模板硬规则

本文件定义 Node 补环境中可复用的原型链骨架。它只约束构造器、prototype 继承、constructor 回指、实例 `[[Prototype]]`、`Symbol.toStringTag` 和 native-like 外观；不写具体环境真值，不替代 `trace_root/descriptor` 证据。

## 落位

- 原型链模板区固定放在主要宿主对象区之后、`window/globalThis` 绑定区之前。
- 宿主对象实例必须先在对应大区用唯一壳创建，例如 `document = rtwatch({ ... }, "document")`、`location = rtwatch({ ... }, "location")`。
- 模板区只对这些唯一壳做 `Object.setPrototypeOf(document, HTMLDocument.prototype)` 这类原型绑定，不得新建第二个实例对象。
- 构造器和 prototype 只能定义一次；后续只允许按证据往既有 prototype 上补方法、getter、descriptor。

## 最小核心链

除非 trace 证明目标链路完全不触达对应对象，否则基础 DOM/BOM 至少保持以下方向：

```text
EventTarget
└─ Node
   └─ Document
      └─ HTMLDocument

EventTarget
└─ Node
   └─ Element
      └─ HTMLElement
         ├─ HTMLDivElement
         ├─ HTMLCanvasElement
         ├─ HTMLFormElement
         ├─ HTMLInputElement
         └─ HTMLIFrameElement

Window
Location
Navigator
Screen
History
Storage
Performance
Event
MessageEvent
```

扩展规则：
- 只补目标链路触达的具体 HTML*Element，不批量生成全量 DOM 类型。
- `document` 必须满足 `document.__proto__ === HTMLDocument.prototype`，并能沿链到 `Document.prototype`、`Node.prototype`、`EventTarget.prototype`。
- DOM 节点和返回对象必须按自身类型落到对应 prototype，例如 canvas 元素落到 `HTMLCanvasElement.prototype`，再沿链到 `HTMLElement -> Element -> Node -> EventTarget`。
- `Audio.prototype === HTMLAudioElement.prototype` 这类别名关系只在目标链路命中时按证据补。

## 构造器规则

每个构造器必须同时处理：
- 构造器函数名和 native-like `toString`。
- `Ctor.prototype.constructor === Ctor`。
- `Object.prototype.toString.call(Ctor.prototype)` 依赖的 `Symbol.toStringTag`。
- 构造器是否允许直接调用或 `new`，以及对应异常外观。
- 构造器静态继承和 prototype 继承要分开处理，例如 `Document.__proto__` 与 `Document.prototype.__proto__` 不是一回事。

默认策略：
- 无证据时，浏览器内置 DOM 构造器按 illegal constructor 处理，不允许随手 `new` 出真实实例。
- 目标链路没有检测构造行为时，只保留最小异常外观，不展开无关构造能力。

## 实例规则

实例只允许在对象大区创建，模板区只绑定原型：
- `document = rtwatch({ ... }, "document")` 在 document 区创建和填值，模板区绑定到 `HTMLDocument.prototype`。
- `location = rtwatch({ ... }, "location")` 在 location 区创建和填值，模板区绑定到 `Location.prototype`。
- `navigator = rtwatch({ ... }, "navigator")` 在 navigator 区创建和填值，模板区绑定到 `Navigator.prototype`。
- `screen`、`history`、`localStorage/sessionStorage`、`performance` 同理。

禁止：
- `document = rtwatch({}, "document")` 之后又在后面重新 `document = ...`。
- 在 helper 区、绑定区或目标 JS 后面重建宿主对象。
- 同一个对象先设 `__proto__`，后面又 `Object.setPrototypeOf` 到另一条链。
- 为了让 `instanceof` 过关，把多个无关对象挂到同一个 prototype。

## descriptor 与 getter

- 自身属性和原型属性要分清；不能把浏览器原型属性随手写到实例上。
- getter/setter 定义在实例还是 prototype，必须按目标证据补。
- getter/setter 函数也要有合理 `name`、native-like `toString`，且不暴露普通函数 `prototype`。
- descriptor 默认值要显式写清，不能依赖 `Object.defineProperty` 的默认 false 或普通赋值的默认 true。

## 验收断言

命中对应对象时，至少检查：
- `Object.getPrototypeOf(instance) === Ctor.prototype`
- `instance instanceof Ctor`
- `Ctor.prototype.constructor === Ctor`
- `Object.getPrototypeOf(Ctor.prototype)` 是否等于父级 prototype
- `Object.getPrototypeOf(Ctor)` 是否等于父级构造器或证据要求的函数对象
- `Object.prototype.toString.call(instance)` 与 `Object.prototype.toString.call(Ctor.prototype)` 的外观
- 目标 JS 实际读取的 descriptor、枚举结果、getter/setter、异常外观是否与 trace 一致

## 进展清单记录

每次补原型链必须在 `补环境进展清单.md` 记录：
- 本轮补了哪个对象的哪条链
- 证据来源：`trace_root/descriptor`、`domtrace`、`jscall` 或本地异常
- 已验证的断言
- 未补的相关链路和原因
