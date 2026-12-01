# iframe / 子 realm

## 对象语义

iframe 是子浏览器上下文，不只是一个 DOM 元素。`contentWindow`、`contentDocument`、子 `location/navigator/screen/storage` 和主子窗口引用关系必须作为一个子 realm 建模。

## 内部状态模型

每个 iframe 元素维护：

- iframe 元素自身属性：`src/name/sandbox/width/height`
- 子 window 状态
- 子 document 状态
- 子 location 状态
- 子 navigator/screen/visualViewport
- 与主窗口共享或隔离的 cookie/storage 引用
- load/readystatechange 事件状态

`contentWindow` 和 `contentDocument` 应由这套子 realm 状态派生。

## 字段派生规则

- `iframe.contentWindow.document === iframe.contentDocument`。
- `iframe.contentDocument.defaultView === iframe.contentWindow`。
- `iframe.contentWindow.top` 指向主 top。
- `iframe.contentWindow.parent` 指向直接父 window。
- `iframe.contentWindow.window/self/globalThis` 指向子 window 自己。
- 子 document 的 `URL/readyState/currentScript` 独立于主 document。

## src 和加载语义

- 写 `iframe.src` 会影响子 location 或记录待加载 URL。
- `src` 为空、`about:blank`、相对 URL、完整 URL 要走 location 解析语义。
- 插入 DOM 后是否触发 load/readystatechange，由子 document 生命周期状态决定。
- iframe 内脚本执行时，`currentScript/defaultView/location` 都应属于子 realm。
- `currentScript`、script append/load 和 iframe runtime 初始化不能过早触发；目标脚本何时执行必须由当前链路证据决定。

## storage / cookie 语义

- 同源 iframe 可能共享 cookie/localStorage/sessionStorage，也可能按上下文隔离。
- 不要默认把主 window 的 storage 对象直接挂给 iframe；至少要确认是共享引用还是共享底层状态。
- 子 document 的 `document.cookie` 应通过子 document URL 作用域判断可见 cookie。

## 返回对象规则

- `document.createElement('iframe')` 返回 HTMLIFrameElement 语义对象。
- `contentWindow` 返回 WindowProxy 风格对象。
- `contentDocument` 返回 Document 语义对象。
- 子 window 的 `document.createElement`、`location`、`navigator` 继续按对应对象语义执行。

## 身份和一致性约束

- 同一 iframe 多次读取 `contentWindow/contentDocument` 应保持稳定身份。
- 子 document 的 `ownerDocument/defaultView` 不要和主 document 混淆。
- 主 `frames[index]`、`frames[name]` 与 iframe 的 `contentWindow` 应一致。
- iframe `postMessage` 链路中的 `event.source` 必须指向实际发送方 window，不能用主 window 或空对象代替。

## 执行模型风险

iframe 是执行模型的一部分，不是字段集合。命中 iframe/anchor runtime 时，只补当前目标链路需要的最小子 realm、load 状态和 postMessage 身份关系；不得先搭完整 iframe 浏览器。

禁止：

- `contentWindow` 只是普通 `{}` 或全局 Proxy 外壳。
- 在 iframe 元素创建、`currentScript` 附着或 DOM append 时提前执行目标脚本。
- 用主 document 直接充当子 document。
- 为了让脚本继续跑而伪造 load 顺序、parent/top/self 关系或 message source。

## 空壳风险

- `contentWindow` 只是 `{}`。
- `contentDocument` 等于主 document。
- 子 window 的 `top/parent/self/window` 关系错误。
- iframe storage/cookie 直接复制主状态，导致同轮读写不一致。
