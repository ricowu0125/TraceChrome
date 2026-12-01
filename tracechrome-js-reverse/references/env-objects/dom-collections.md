# DOM 集合

## 对象语义

DOM 集合是“类数组对象”，不是普通数组。核心内容是 length、数字索引、命名查找、迭代、枚举顺序，以及 live/static 更新策略。

## 内部状态模型

集合实现至少维护：

- 内部 items 列表
- 数字索引到 item 的映射
- `length`
- 可选 name/id 映射
- 是否 live collection
- 所属来源，例如 document、parent node、attributes 或 plugin store

不要直接用数组暴露给目标，除非目标完全不检查集合外观。

## 字段和索引规则

- `length` 从 items 数量派生。
- `collection[0]` 与 `item(0)` 应指向同一对象。
- 越界 `item(index)` 通常返回 `null`。
- `namedItem(name)` 按接口规则匹配 `id/name` 或内部 name 表。
- `for...of`、`keys/values/entries` 是否存在要符合对应集合接口。
- `Object.keys`、`ownKeys`、数字索引和命名属性的枚举顺序要来自集合模型。

## live / static 规则

- `HTMLCollection`、`document.forms/images/scripts/links` 常见为 live：DOM 变化后集合内容变化。
- `querySelectorAll` 返回的 `NodeList` 常见为 static：创建后不随 DOM 变化。
- `childNodes` 是 NodeList，但可能随节点树变化。
- 是否 live 不能由文件名猜，应由对象来源决定。

## 具体集合语义

- `NodeList`：数字索引、length、item、可能可迭代。
- `HTMLCollection`：数字索引、length、item、namedItem。
- `DOMTokenList`：token 顺序、`value/toString`、`contains/add/remove/toggle`，并同步来源字符串。
- `NamedNodeMap`：attribute 列表、`getNamedItem/setNamedItem/removeNamedItem`、attr.ownerElement。
- `CSSStyleDeclaration`：属性名索引、`cssText`、`getPropertyValue/setProperty/removeProperty`。
- `PluginArray/MimeTypeArray`：索引、name 查找、plugin 与 mimeType 的互相引用。

## 写入和方法语义

- `DOMTokenList.add` 不重复追加同一 token。
- `DOMTokenList.remove` 删除 token 后同步 className。
- `toggle(token, force)` 根据 force 或当前存在性返回 boolean。
- `NamedNodeMap.setNamedItem` 会替换同名 attr。
- `CSSStyleDeclaration.setProperty` 会影响属性读取和 `cssText`。

## 身份和一致性约束

- 集合 item 的 `ownerDocument/ownerElement/enabledPlugin` 等引用要回到来源对象。
- live collection 多次读取可以是同一集合对象，但内容随来源变化。
- static collection 多次读内容不应因 DOM 后续变化自动改变。
- `collection[i]`、`item(i)`、迭代结果应是同一 item 身份。

## 空壳风险

- 用数组冒充集合，`Array.isArray`、constructor、item/namedItem 全错。
- `length` 固定不变。
- `namedItem` 缺失，目标按 id/name 查找失败。
- `classList` 修改后 `className` 不变。
- plugin/mimeType 只有 length，没有 item 内容和 enabledPlugin 引用。
