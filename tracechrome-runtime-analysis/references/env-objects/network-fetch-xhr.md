# 网络和请求对象

## 对象语义

fetch、XHR、Request、Response、Headers、URLSearchParams、FormData、Blob/File、WebSocket 都是请求边界对象。它们的核心是 URL、Header、body、状态机、异步回调和字节编码。

## Headers 语义

内部状态：

- header name 到 value 的映射
- 原始插入顺序或规范化顺序
- 重复 header 合并策略

规则：

- name 大小写通常规范化比较，但输出顺序和字符串可能影响签名。
- `append` 与 `set` 不同；append 可能合并值。
- `get/has/delete/forEach/entries` 来自同一映射。
- 不要用普通对象替代 Headers。

## URLSearchParams / FormData

内部状态：

- 有序 key/value 列表
- 允许重复 key
- 编码策略

规则：

- `append` 追加新项，`set` 替换同名项。
- `get` 返回第一个匹配值，`getAll` 返回所有值。
- `toString()` 必须保留顺序和编码语义。
- FormData value 可以是字符串、Blob 或 File。

## Request / Response

Request 状态：

- `url/method/headers/body/credentials/mode/cache/redirect/referrer`
- body used 状态

Response 状态：

- `status/statusText/ok/url/headers/body`
- body used 状态

规则：

- `text/json/arrayBuffer/blob/formData` 返回 Promise。
- body 只能消费一次，除非 clone。
- `clone()` 返回共享内容的新对象，但 body used 状态要独立处理。

## fetch 语义

- `fetch(input, init)` 返回 Promise。
- input 可以是字符串、URL 或 Request。
- init headers/body/method 会合并或覆盖 Request 状态。
- resolve Response 或 reject 错误对象，不能同步返回结果。

## XMLHttpRequest 状态机

内部状态：

- `readyState`
- `status/statusText`
- `response/responseText/responseURL`
- request method/url/headers/body
- event/listener

规则：

- `open` 设置请求基本信息并进入 OPENED。
- `setRequestHeader` 在 OPENED 后、send 前有效。
- `send` 记录 body 并触发 readyState/onreadystatechange/onload/onerror 变化。
- XHR 事件的 `target/currentTarget` 指向 XHR 实例。

## Blob / File / FileReader

- Blob 维护字节数组、`size/type`。
- File 额外维护 `name/lastModified`。
- `arrayBuffer/text` 返回 Promise。
- FileReader 是事件式异步对象，`result/error/readyState` 随读取变化。

## WebSocket / EventSource

- WebSocket 维护 `url/readyState/protocol/extensions/bufferedAmount`。
- `send(data)` 的 data 可以是字符串、Blob、ArrayBuffer、TypedArray。
- `message` 事件 data 类型要和帧内容一致。
- EventSource 维护 `url/readyState/withCredentials` 和 message/error/open 事件。

## 空壳风险

- Headers 用普通对象导致大小写、顺序、append/set 错。
- `Response.json()` 同步返回对象。
- XHR `send` 空函数，没有 readyState 和事件变化。
- URLSearchParams 重新排序 query，导致签名边界错。
- WebSocket 只有 `send`，没有 readyState 和 message 事件内容。
