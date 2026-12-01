# location

## 对象语义

`location` 是 URL 状态机，不是一个 `href` 字符串。`href`、`origin`、`protocol`、`host`、`hostname`、`port`、`pathname`、`search`、`hash`、`toString()` 都应该从同一份内部 URL 状态派生。

## 内部状态模型

本地实现至少维护：

- `scheme/protocol`
- `username/password`，目标读到时才补
- `hostname`
- `port`
- `pathname`
- `search`
- `hash`
- 原始 `href` 序列化规则

不要分别散写 `href/search/origin`，否则 setter 或相对 URL 解析后容易不一致。

## 字段派生规则

- `href`：完整序列化 URL。
- `origin`：`protocol + "//" + host`，非标准 scheme 需要按当前对象表现处理。
- `host`：`hostname` 加可见 `port`。
- `pathname`：必须以 `/` 为路径语义，空路径是否显示 `/` 由当前 URL 形态决定。
- `search`：有 query 时带 `?`，没有时为空字符串。
- `hash`：有 fragment 时带 `#`，没有时为空字符串。
- `toString()`、字符串拼接、模板字符串应与 `href` 一致。

## 写入和方法语义

- 写 `href`：整体替换内部 URL。
- 写 `protocol/host/hostname/port/pathname/search/hash`：只替换对应部分，再重新派生其它字段。
- 写 `search` 时，输入是否带 `?` 都要归一到浏览器可见形态。
- 写 `hash` 时，输入是否带 `#` 都要归一到浏览器可见形态。
- `assign(url)`：按当前 `href` 解析相对 URL，并更新内部 URL 或记录导航意图。
- `replace(url)`：同 `assign` 的 URL 解析语义，但是否保留 history 由调用点决定。
- `reload()`：如果目标只检测调用存在，不改变 URL；如果后续读取依赖 reload 状态，要记录调用次数或标记。

## 返回对象规则

- `new URL(relative, location.href)` 使用同一套 URL 解析结果。
- `location` 作为字符串参数传入时，应走 `href` 序列化。
- `document.location` 如果存在，应与当前 document 的 location 状态一致。

## 身份和一致性约束

- `window.location`、全局 `location`、`document.location` 是否同一对象，要由所属 window/document 的状态决定。
- `document.URL` 通常是 location 当前 `href` 的快照或派生值；不要和 `location.href` 使用两套来源。
- iframe 子 window 应有自己的 location 状态，不能默认复用主 window。
- 页面 URL、脚本 URL、接口 URL 是不同概念；不能混成同一个 `href`。

## 空壳风险

- 只补 `location.href`，但 `origin/search/pathname/hash` 为空或互相矛盾。
- `assign/replace` 是空函数，写入后再读仍旧值。
- 相对 URL 不按当前 `href` 解析。
- 主窗口和 iframe 共用同一个 location 对象，导致子 realm 身份错误。
