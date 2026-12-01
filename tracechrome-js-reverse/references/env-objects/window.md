# window / WindowProxy

## 对象语义

`window` 是全局对象、宿主 API 容器和窗口关系入口。`WindowProxy` 不是普通对象；它要维持 `self/window/globalThis/top/parent/frames` 的身份关系，并承载 document、location、navigator、screen、history、storage、performance 等对象引用。

## 内部状态模型

每个 window 至少维护：

- 自身全局对象引用
- 所属 `document`
- `location`
- `navigator`
- `screen` / `visualViewport`
- `history`
- storage 引用
- 事件 listener 表
- 窗口尺寸和坐标状态
- 父子窗口关系：`top/parent/frames/opener`
- 全局构造器和宿主方法表

主窗口和 iframe 子窗口是不同 window 状态，不能共用一份对象。

## 字段派生规则

- 主窗口常见关系：`window === self === globalThis`。
- `window.document.defaultView === window`。
- `window.location` 与 `document.location` 来自同一 URL 状态。
- `window.length` 通常由子 frame 数量派生。
- `innerWidth/innerHeight/outerWidth/outerHeight/devicePixelRatio` 与 screen/visualViewport 尺寸应能互相解释。
- `frames[i]`、`frames.length`、`iframe.contentWindow` 由 iframe 子窗口集合派生。

## 方法和事件语义

- `addEventListener/removeEventListener/dispatchEvent` 共享 EventTarget 语义。
- `requestAnimationFrame` 回调时间要与 performance 时间源一致。
- `setTimeout/setInterval/queueMicrotask` 的调度结果不能和 Promise/Worker message 时序冲突。
- `matchMedia(query)` 返回 MediaQueryList，不是 boolean。
- `getComputedStyle(element)` 返回 CSSStyleDeclaration 语义对象。

## 全局属性语义

- 全局构造器是否存在、在哪一层、是否可枚举，属于 window 外观内容的一部分。
- Node 私有全局如 `process/Buffer/require/module` 不应从 window 泄漏出来。
- 宿主方法、构造器和实例对象需要合理的 `name`、prototype、不可构造/可构造语义。

## 身份和一致性约束

- iframe 子窗口：`child.window === child.self === child.globalThis`。
- `child.top` 指向主窗口，`child.parent` 指向直接父窗口。
- `iframe.contentWindow.document === iframe.contentDocument`。
- `document.defaultView` 必须回指所属 window。
- 多次读取同一核心对象应保持稳定身份，除非 API 明确返回新对象。

## 空壳风险

- `window = global`，导致 Node 特征泄漏。
- `top/parent/frames` 全部指向同一个空对象。
- 只补 `innerWidth`，screen/visualViewport/outerWidth 不一致。
- 构造器只是名字表，没有 prototype、instanceof 和属性归属语义。
