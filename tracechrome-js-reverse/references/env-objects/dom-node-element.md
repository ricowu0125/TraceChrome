# DOM 节点和元素

## 对象语义

DOM 节点是带树关系、属性表、文本内容、样式子对象和布局读数的对象。具体元素还带各自的 HTML/SVG 专有 property。不能用普通对象替代。

## 内部状态模型

每个节点至少维护：

- `nodeType`
- `nodeName/tagName/localName`
- `ownerDocument`
- `parentNode/parentElement`
- `childNodes/children`
- attributes 表
- property 状态，例如 `id/className/src/href/value/name/type`
- `textContent/innerHTML/outerHTML`
- listener 表

元素节点额外维护：

- `style`
- `dataset`
- `classList`
- layout box：client/offset/scroll/rect

## 字段派生规则

- `nodeName/tagName` 对 HTML 元素通常大写，`localName` 通常小写。
- `id/className` 与 attributes 中的 `id/class` 需要同步。
- `dataset.foo` 从 `data-foo` attribute 派生，写入也应反向同步。
- `classList` 从 `className` 派生，增删 token 后同步 `className`。
- `children` 只包含元素节点，`childNodes` 包含所有子节点。
- `innerHTML/outerHTML/textContent` 由节点树或显式内容状态派生。

## 写入和方法语义

- `setAttribute(name, value)` 修改 attribute 表，并同步相关 property。
- `getAttribute(name)` 不存在通常返回 `null`。
- `removeAttribute(name)` 删除 attribute 并同步相关 property。
- `appendChild(node)` 从旧 parent 移除 node，再挂到新 parent。
- `removeChild(node)` 需要断开 parent 引用。
- `insertBefore(node, ref)` 要按 ref 位置插入；ref 为 null 时等同 append。
- `contains(node)` 和 `compareDocumentPosition(node)` 由树关系决定。

## 特殊元素语义

- `HTMLScriptElement`：`src/type/async/defer/onload/onerror`、插入后加载/执行。
- `HTMLIFrameElement`：`contentWindow/contentDocument`、子 realm。
- `HTMLCanvasElement`：`width/height/getContext/toDataURL`，命中后转 canvas 语义。
- `HTMLImageElement`：`src/complete/naturalWidth/naturalHeight/onload/onerror`。
- `HTMLAnchorElement`：`href` 派生 `protocol/host/pathname/search/hash`。
- `HTMLInputElement`：`value/checked/type/name/defaultValue` 与表单状态。
- `HTMLFormElement`：`elements` 集合、提交目标和字段集合。

## 返回对象规则

- `getBoundingClientRect()` 返回 DOMRect 语义对象，字段互相派生。
- `style` 返回 CSSStyleDeclaration 语义对象。
- `attributes` 返回 NamedNodeMap。
- `classList` 返回 DOMTokenList。
- `dataset` 返回 DOMStringMap 风格对象。

## 身份和一致性约束

- 一个节点多次返回应保持同一对象身份，除非方法语义明确创建新节点。
- `child.parentNode`、`parent.childNodes`、`ownerDocument` 必须互相一致。
- 节点在不同 document 之间移动时，是否更新 ownerDocument 要按采用/adopt 语义处理。
- 元素事件对象的 `target` 应回指该元素。

## 空壳风险

- 元素只有 `tagName`，没有 attributes/property 同步。
- `style/classList/dataset/attributes` 是空对象。
- layout 字段互相矛盾，例如 rect width 与 offsetWidth 完全不相关。
- `appendChild` 不维护 parent/children，导致后续查询和集合失真。
