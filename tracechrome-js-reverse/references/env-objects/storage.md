# storage / cookie

## 对象语义

`localStorage`、`sessionStorage`、`document.cookie` 都是同轮状态容器，不是静态字段。Storage 关注 key/value Map、顺序、字符串化和属性访问；cookie 关注 CookieJar、可见性、覆盖和 Header 输出。

## Storage 内部状态模型

为每个 Storage 对象维护：

- 内部 Map：保存字符串 key 到字符串 value。
- key 顺序：用于 `length`、`key(index)`、枚举和索引行为。
- 属性镜像：目标如果直接读 `localStorage.foo`，需要和 Map 同步。
- 所属作用域：主 window、iframe、session 或跨轮持久状态。

`localStorage` 和 `sessionStorage` 不应共用同一 Map，除非当前对象关系明确要求。

## Storage 字段和方法语义

- `length` 从当前 key 数量派生。
- `getItem(key)`：key 不存在返回 `null`，不是 `undefined`。
- `setItem(key, value)`：key 和 value 都按字符串保存；新 key 追加到顺序末尾。
- `removeItem(key)`：删除 Map 项和属性镜像。
- `clear()`：清空 Map、顺序和属性镜像。
- `key(index)`：返回对应顺序 key；越界返回 `null`。
- 直接属性写入如果被目标使用，要决定是否同步到 Storage Map；不要一边可读一边不可枚举地漂移。

## Cookie 内部状态模型

CookieJar 至少维护：

- name/value
- domain/path 可见性
- expires/max-age
- secure/httpOnly/sameSite 等属性的可见影响
- 写入顺序或输出顺序
- 当前 document URL 作用域

`document.cookie` getter 只输出当前 document 可见且非 httpOnly 的 cookie。HTTP `Cookie` header 是请求边界输出，不等同于 `document.cookie` 的原始字符串变量。

## Cookie 写入和派生规则

- `document.cookie = raw` 只解析第一段 name/value 为 cookie 内容，后续段是 attributes。
- 同名、同 domain/path 的 cookie 写入应覆盖旧值。
- 过期或 max-age 失效的 cookie 不应继续出现在 getter 或请求 header。
- getter 输出形态通常是 `name=value; name2=value2`，顺序要来自 CookieJar 状态。
- 服务端 Set-Cookie 后，同轮后续 `document.cookie` 和请求 header 应反映状态变化。

## IndexedDB / CacheStorage 语义

`indexedDB` 和 `caches` 如果只被检测存在，保持接口外观即可；一旦目标读取内容，就要维护异步对象状态：

- `indexedDB.open()` 返回 request 对象，不是数据库本身。
- request 的 `onsuccess/onerror/onupgradeneeded`、`result`、`error`、`transaction` 要互相关联。
- `caches.open()` 返回 Promise，resolve 为 Cache 对象。
- `cache.match()` 返回 Promise，resolve 为 Response 或 `undefined`。

## 身份和一致性约束

- `window.localStorage === localStorage` 应与当前全局一致。
- iframe storage 是否共享主窗口，由 iframe 作用域决定，不能默认复制。
- Storage Map、属性镜像、`length`、`key(index)`、枚举顺序必须来自同一份状态。
- CookieJar、`document.cookie`、请求 Header、Set-Cookie 写入必须能互相解释。

## 空壳风险

- `getItem` 返回 `undefined`。
- `setItem` 不字符串化，导致后续 hash 结果不同。
- `length` 是固定数字，不随写入删除变化。
- cookie 只是普通字符串，多次写入覆盖和 attributes 全丢。
- token 生成成功后没有把同轮 cookie/header/storage 状态带到后续请求。
- `indexedDB.open` 同步返回数据库对象，`caches.match` 同步返回普通对象。
