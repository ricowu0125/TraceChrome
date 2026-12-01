# 事件和输入设备

## 对象语义

事件系统由 EventTarget listener 表、事件对象字段、传播路径、默认行为状态和输入设备内容组成。事件不是 `{ type: "click" }`。

## EventTarget 状态模型

每个 EventTarget 维护：

- listener 列表
- listener 的 type、callback、capture、once、passive、signal
- `onxxx` 属性回调
- 当前 dispatch 状态

`addEventListener`、`removeEventListener`、`dispatchEvent` 都操作这份状态。

## Event 基础字段

事件对象维护：

- `type`
- `target`
- `currentTarget`
- `eventPhase`
- `bubbles`
- `cancelable`
- `defaultPrevented`
- `composed`
- `isTrusted`
- `timeStamp`
- propagation stopped 标记
- immediate stopped 标记

`preventDefault()` 只在 cancelable 时改变 `defaultPrevented`。`stopPropagation()` 和 `stopImmediatePropagation()` 影响后续 listener。

## 传播和身份规则

- `target` 在整次派发中保持原始目标。
- `currentTarget` 随当前 listener 所属对象变化。
- listener 内的 `this` 通常等于 `currentTarget`。
- `composedPath()` 返回从 target 到 window 的路径数组，顺序要与 DOM 树一致。
- 冒泡、捕获和目标阶段影响 listener 执行顺序。

## 输入事件内容

Mouse/Pointer：

- 坐标组：`clientX/Y`、`pageX/Y`、`screenX/Y` 要互相可解释。
- 按钮组：`button/buttons`、修饰键、pointerId、pointerType、pressure。

Touch：

- `touches/targetTouches/changedTouches` 是 TouchList 语义。
- Touch 对象包含 identifier、target、坐标组。

Keyboard：

- `key/code/keyCode/which` 是同一按键状态的不同表现。
- 修饰键字段要与 `getModifierState` 一致。

Wheel/Input/Clipboard/Device：

- wheel delta 字段要成组。
- input 事件的 `data/inputType/isComposing` 来自输入状态。
- ClipboardEvent 的 `clipboardData` 是 DataTransfer 语义对象。
- DeviceMotion/DeviceOrientation 字段是设备状态对象，不是随机数字。

## 时间语义

- `timeStamp` 应与性能时间源或事件系统时间源一致。
- 多个事件的时间顺序不能倒置，除非当前环境确实如此。
- 事件回调里写入的状态，后续目标读取必须可见。

## 空壳风险

- `addEventListener` 只是空函数，没有 listener 表。
- `dispatchEvent` 不设置 `target/currentTarget`。
- `isTrusted` 随便写 true。
- `composedPath()` 返回空数组。
- 鼠标/触摸坐标字段互相矛盾。
