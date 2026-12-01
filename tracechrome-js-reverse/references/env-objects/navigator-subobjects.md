# navigator 子对象

## 对象语义

navigator 子对象通常是独立接口：集合、权限状态、设备管理器、Promise 返回对象或事件目标。不能把它们补成普通 `{}`。

## userAgentData

内部状态：

- `brands` / `fullVersionList`
- `mobile`
- `platform`
- high entropy values 字段表

语义：

- `brands` 是有顺序的对象数组。
- `getHighEntropyValues(keys)` 返回 Promise，resolve 对象只包含请求的字段和必要基础字段。
- `mobile/platform` 要和顶层 navigator profile 一致。

## permissions / PermissionStatus

内部状态：

- permission name 到 state 的映射
- pending/reject/resolve 策略
- onchange listener

语义：

- `permissions.query(desc)` 返回 Promise。
- resolve 值是 PermissionStatus，包含 `name/state/onchange`。
- `state` 影响 geolocation/media/clipboard 等 API 的成功或失败。
- reject 要有合理错误对象，不是同步 throw 普通字符串。

## plugins / mimeTypes

内部状态：

- plugin 列表
- mimeType 列表
- plugin 与 mimeType 的双向引用
- name/filename/description/type/suffixes

语义：

- 使用 PluginArray / MimeTypeArray 集合语义。
- `mimeType.enabledPlugin` 回指对应 plugin。
- `plugins[name]`、`item()`、`namedItem()` 和索引项应一致。

## connection

内部状态：

- `effectiveType`
- `rtt`
- `downlink`
- `saveData`
- change listener

语义：

- 字段属于同一网络状态，不能随机组合。
- `addEventListener('change')` 走 EventTarget。
- 多次读取应保持同一 NetworkInformation 对象或同一状态来源。

## mediaDevices / geolocation

mediaDevices：

- `enumerateDevices()` 返回 Promise，resolve 设备数组。
- `getUserMedia()` 返回 Promise，resolve/reject 受权限和安全上下文影响。
- 设备项的 `kind/label/deviceId/groupId` 要成组。

geolocation：

- `getCurrentPosition(success, error, options)` 是回调 API。
- 成功回调参数是 position 对象，含 coords/timestamp。
- 失败回调参数是 GeolocationPositionError 语义对象。
- `watchPosition` 返回 watch id，`clearWatch` 取消。

## storage / credentials / clipboard / serviceWorker / battery

- `navigator.storage.estimate()` 返回 Promise，resolve `{ usage, quota }`。
- `credentials.get/create/store` 返回 Promise，返回 credential 或 null。
- `clipboard.readText/writeText` 返回 Promise，权限或安全上下文会影响结果。
- `serviceWorker.ready` 是 Promise，`controller` 可为 null 或 ServiceWorker 对象。
- `getBattery()` 返回 Promise，resolve BatteryManager。

## 身份和一致性约束

- 子对象状态要和 navigator 顶层 profile、permissions、页面 URL 和安全上下文一致。
- Promise resolve 的对象如果后续被读，必须保持对象身份和字段。
- PermissionStatus、NetworkInformation、BatteryManager 等可作为 EventTarget。

## 空壳风险

- `permissions.query` 同步返回 `{ state: "granted" }`。
- `userAgentData.getHighEntropyValues` 返回固定全字段对象，不管 keys。
- `mediaDevices.enumerateDevices` 同步返回数组。
- `serviceWorker.ready` 是普通对象，缺 Promise 语义。
- plugin/mimeType 没有双向引用。
