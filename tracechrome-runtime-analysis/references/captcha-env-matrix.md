# 验证码补环境矩阵

本文列出验证码类任务常见宿主缺口。矩阵只提供排查方向，不是默认补丁表。只有目标链路触达且造成入口、分支、proof、请求或业务验证阻塞时，才允许补。

## DOM layout

优先级最高，常影响滑块、点选、宫格：

```text
getBoundingClientRect()
getClientRects()
clientWidth / clientHeight
offsetWidth / offsetHeight
scrollWidth / scrollHeight
naturalWidth / naturalHeight
elementFromPoint()
style.left / top / width / height / transform
CSS zoom / transform scale
devicePixelRatio
```

证据门槛：proof 坐标错误、事件 target 错误、轨道宽度错误、点击点偏移、题面组件分支不一致。

## 事件系统

```text
addEventListener / removeEventListener / dispatchEvent
mousedown / mousemove / mouseup / click
pointerdown / pointermove / pointerup
touchstart / touchmove / touchend
keydown / keyup / input / focus / blur
wheel / scroll
event.target / currentTarget
button / buttons / pointerId / pointerType
clientX / clientY / pageX / pageY / screenX / screenY
timeStamp
preventDefault / stopPropagation / cancelable / defaultPrevented
```

证据门槛：轨迹、点击、输入或行为事件进入 proof；或 jscall/trace 证明事件字段被读取。

## CSSOM

```text
getComputedStyle()
CSSStyleDeclaration
classList
dataset
matches / closest
querySelector / querySelectorAll
transition / animation event
```

证据门槛：组件按样式分支、元素查找失败、尺寸来自 computed style。

## 图片和 canvas

```text
Image
HTMLImageElement.onload / onerror
src / complete / naturalWidth / naturalHeight
canvas.getContext("2d")
drawImage / getImageData / putImageData
toDataURL / toBlob
TextMetrics
```

证据门槛：题面图片加载状态影响渲染或 proof；canvas 输出进入指纹或图像处理。不要默认 patch canvas 指纹。

## WebGL / GPU

```text
canvas.getContext("webgl")
getParameter
getExtension
readPixels
shader / buffer / texture API
```

证据门槛：WebGL 值进入目标 proof、fingerprint 或请求 body。仅因默认值不同不得 patch。

## 观察器

```text
MutationObserver
ResizeObserver
IntersectionObserver
PerformanceObserver
```

证据门槛：组件等待 observer 回调后才创建题面、更新尺寸或触发请求。

## 计时与性能

```text
Date.now / new Date
performance.now
requestAnimationFrame / cancelAnimationFrame
setTimeout / setInterval
queueMicrotask / Promise
Error.stack
```

证据门槛：时间进入 proof 或签名；或异步等待导致请求不触发。trace 卡顿默认是观测扰动，不作为真实时间。

## 存储与会话

```text
document.cookie
localStorage
sessionStorage
IndexedDB
CacheStorage
history / location / referrer
```

证据门槛：状态参与初始化、题面、token、风控分支或业务放行。

## Worker / iframe / message

```text
Worker / Blob / URL.createObjectURL
postMessage / MessageChannel
iframe.contentWindow / contentDocument
cross-origin 外观
wasm 外围加载
```

证据门槛：目标 JS 在 worker/iframe 生成 proof 或通过 message 返回关键参数。

## 媒体与设备

```text
navigator.userAgent / platform / language / languages
screen / visualViewport
matchMedia
DeviceMotion / DeviceOrientation
AudioContext
mediaDevices
plugins / mimeTypes
```

证据门槛：字段进入 proof 或风控指纹。不要为了长度相近批量补设备指纹。

## 执行层差异

Node/rtproxy.js 路线需要先由 rtproxy.js 吐出当前路径事实，再按 TraceChrome trace 手动补外观和事件。

RuyiDOM 路线优先使用真实 Gecko 对象，只补因果阻塞差异；不得把真实对象再套成大 Proxy 环境。
