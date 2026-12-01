# navigator

## 对象语义

`navigator` 是浏览器身份、能力、权限、设备和上报接口的入口。顶层字段多是只读环境状态；部分字段返回复杂子对象或 Promise API。

## 内部状态模型

维护一份 navigator profile：

- UA 族：`userAgent/appVersion/platform/vendor`
- 语言：`language/languages`
- 自动化和能力：`webdriver/cookieEnabled/onLine`
- 硬件：`hardwareConcurrency/deviceMemory/maxTouchPoints`
- plugins/mimeTypes 数据源
- 子对象引用：connection、permissions、userAgentData、mediaDevices、geolocation、storage、credentials、clipboard、serviceWorker
- sendBeacon 调用记录或请求边界状态

顶层字段和子对象不能从不同 profile 拼接。

## 字段派生规则

- `language` 通常应与 `languages[0]` 一致。
- `platform/vendor/userAgent/appVersion` 属于同一浏览器身份组合。
- `webdriver` 的缺失、false、undefined 是不同可观察语义。
- `plugins.length`、`mimeTypes.length` 和集合内容必须来自同一 plugin store。
- `cookieEnabled` 应与 cookie/storage 可用状态不冲突。

## 方法语义

- `sendBeacon(url, body)` 返回 boolean，并可能记录一次上报意图或进入请求边界。
- `javaEnabled()` 如果存在，返回 boolean，且 native 外观与 Navigator 方法一致。
- 顶层方法不应只返回 undefined，除非该 API 在目标环境确实如此。

## 子对象入口

这些字段读取后转对应子对象语义：

- `navigator.userAgentData`
- `navigator.connection`
- `navigator.permissions`
- `navigator.plugins`
- `navigator.mimeTypes`
- `navigator.mediaDevices`
- `navigator.geolocation`
- `navigator.storage`
- `navigator.credentials`
- `navigator.clipboard`
- `navigator.serviceWorker`
- `navigator.getBattery()`

## 身份和一致性约束

- 同一 navigator 下多次读取同一子对象应保持稳定身份，除非 API 明确返回新对象。
- plugin 与 mimeType 的互相引用要一致。
- 权限状态会影响 media/geolocation/clipboard 等子对象返回内容。
- iframe 子 window 的 navigator 可以共享 profile，但不应直接复用主 window 身份对象，除非当前上下文要求。

## 空壳风险

- 只补 `userAgent/platform/language`。
- `languages` 是字符串而不是数组。
- `plugins/mimeTypes` 用普通数组，缺 item/namedItem/enabledPlugin。
- `sendBeacon` 空函数返回 undefined。
