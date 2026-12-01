# document

## 对象语义

`document` 是 DOM 树、生命周期、脚本执行上下文、cookie 和查询/创建工厂的组合对象。它不是 `readyState` 加几个方法的普通对象。

## 内部状态模型

本地实现至少维护：

- 所属 `defaultView`
- `documentElement/head/body`
- DOM 节点树
- 当前 `readyState`
- `currentScript`
- URL/referrer/domain/title/visibility 等文档状态
- scripts/forms/images/links/styleSheets 等集合来源
- CookieJar 引用
- 事件 listener 表

这些状态应该集中维护，再由字段和方法派生，不要各字段独立写死。

## 字段派生规则

- `document.defaultView.document === document`。
- `document.URL`、`document.location`、`location.href` 应来自同一文档 URL 状态。
- `document.cookie` 通过 CookieJar getter/setter 派生。
- `document.scripts/forms/images/links` 从 DOM 树派生集合。
- `document.documentElement/head/body` 是真实元素节点，带 ownerDocument。
- `readyState` 可能影响事件和脚本分支，不能默认永远 `complete`。

## 创建和查询语义

- `createElement(tag)` 返回具体元素对象，不是 `{}`。
- `createElement('script')` 要具备 script 元素内容：`src`、`async/defer`、`onload/onerror`、listener、插入后加载/执行语义。
- `createElement('iframe')` 返回 iframe 元素，并能产生子 realm。
- `createElement('canvas')` 返回 canvas 元素；只有目标继续命中 canvas 方法时才进入 canvas 语义。
- `querySelector/getElementById/getElementsByTagName` 的返回值应来自 DOM 树或明确的选择器映射。
- 返回集合时，要使用集合语义：length、索引、item/namedItem、live/static。

## 插入、删除和生命周期

- `appendChild/removeChild/insertBefore` 要维护 parent、children、childNodes、ownerDocument。
- 插入 script 可能改变 `currentScript`、触发 load/error、影响 scripts 集合。
- 插入 iframe 可能触发子 document 生命周期和 load 事件。
- `currentScript` 通常只在脚本执行期间指向当前 script，执行后恢复或变成 `null`。

## 返回对象规则

- DOM 方法返回节点后，如果目标继续读属性、方法、descriptor 或父子关系，返回节点必须继续具备节点语义。
- `createTextNode` 返回 text node，`nodeType/nodeValue/textContent` 要一致。
- `createEvent` / `new Event` 返回事件对象，进入事件语义。
- `implementation.createHTMLDocument` 返回新的 document，不是主 document 别名。

## 身份和一致性约束

- `element.ownerDocument === document`。
- `document.defaultView.document === document`。
- `document.documentElement.ownerDocument === document`。
- `document.getElementById(id)` 返回的对象应与 DOM 树中对应节点同一身份。
- iframe 子 document 的 `defaultView` 是子 window，不是主 window。

## 空壳风险

- `createElement` 只返回 `{}`，导致 script/iframe/canvas 后续语义断裂。
- `document.cookie` 是普通字符串，不接 CookieJar。
- `currentScript` 永远 `null`，但目标通过 script URL 或属性定位。
- `appendChild` 返回节点但不更新 DOM 树和集合。
- `scripts/forms/images/links` 是普通数组，缺集合语义。
