# 权限 / 设备 / 环境探测

## 对象语义

权限和设备对象是浏览器能力状态。它们通常影响 navigator 子对象、media/geolocation/clipboard 成功失败、事件回调和指纹内容。

## PermissionStatus

内部状态：

- `name`
- `state`
- `onchange`
- listener 表

规则：

- `state` 通常是 `granted/denied/prompt`。
- 权限变化时触发 change 事件，target/currentTarget 指向 PermissionStatus。
- 同一 permission name 的状态应和相关设备 API 行为一致。

## BatteryManager

内部状态：

- `charging`
- `chargingTime`
- `dischargingTime`
- `level`
- listener 表

规则：

- `level` 是 0 到 1 的数值。
- charging 状态和 chargingTime/dischargingTime 应互相解释。
- change 事件应更新后再回调。

## NetworkInformation

内部状态：

- `effectiveType`
- `rtt`
- `downlink`
- `saveData`
- listener 表

规则：

- 网络字段属于同一网络状态，不要随机组合。
- change 后再读应得到新状态。

## MediaQueryList

内部状态：

- 原始 query 字符串
- 当前 `matches`
- listener 表

规则：

- `matchMedia(query)` 返回 MediaQueryList。
- `matches` 应基于 window/screen/viewport/display 状态派生。
- 支持 `addEventListener('change')` 和旧式 `addListener` 时，两者要操作同一 listener 状态。

## Clipboard / Notification / Orientation

- Clipboard 方法返回 Promise，内容读写受权限和安全上下文影响。
- Notification 的 `permission` 和 `requestPermission()` 结果要一致。
- `screen.orientation.type/angle` 和 screen/window 尺寸方向要一致。
- `orientation.lock()` 通常返回 Promise 或抛异常，不是空函数。

## 身份和一致性约束

- `navigator.permissions.query` 返回的 PermissionStatus 要影响对应 API 行为。
- `navigator.connection` 与 NetworkInformation 对象是同一状态来源。
- `matchMedia` 的结果要和 screen/visualViewport/layout 状态同源。
- device motion/orientation 事件字段要和权限和设备状态一致。

## 空壳风险

- `matchMedia` 直接返回 true/false。
- permission 状态和 geolocation/media/clipboard 行为矛盾。
- Battery 字段组合不可能。
- `orientation.lock` 空函数同步返回 undefined。
