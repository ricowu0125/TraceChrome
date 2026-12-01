# 对象语义索引

这个索引用于在 AI 已确认“需要补某个对象”之后，快速定位对象内容语义。是否该补、凭什么补、补到哪一轮，由 skill 决定。

| 命中对象或返回值 | 阅读文件 | 主要内容语义 |
|---|---|---|
| `window/globalThis/self/top/parent/frames/opener` | `window.md` | 全局对象身份、WindowProxy、跨窗口引用、全局属性派生 |
| `document/currentScript/readyState/createElement/querySelector` | `document.md` | document 内部树、生命周期、currentScript、DOM 查询和创建返回对象 |
| `Node/Element/HTMLElement/HTMLScriptElement/HTMLCanvasElement` | `dom-node-element.md` | 节点树、attribute/property 同步、style/dataset/classList、布局字段 |
| `NodeList/HTMLCollection/DOMTokenList/NamedNodeMap` | `dom-collections.md` | length、索引、item/namedItem、迭代、live/static 集合 |
| `location/document.URL/URL` | `location.md` | URL 状态机、字段派生、setter、相对 URL 解析 |
| `screen/visualViewport/screen.orientation` | `screen.md` | 屏幕、窗口、viewport、方向和尺寸一致性 |
| `iframe/contentWindow/contentDocument` | `iframe.md` | 子 realm、主子窗口关系、子 document/location/navigator/storage |
| `localStorage/sessionStorage/document.cookie/indexedDB/caches` | `storage.md` | Storage Map、CookieJar、同轮状态、IDB/Cache 异步对象 |
| `navigator` 顶层字段 | `navigator.md` | Navigator 字段组、plugins/mimeTypes 入口、sendBeacon |
| `navigator.userAgentData/permissions/connection/mediaDevices/geolocation` | `navigator-subobjects.md` | 子对象、Promise、PermissionStatus、设备/权限返回内容 |
| `fetch/XMLHttpRequest/Request/Response/Headers/FormData/Blob/WebSocket` | `network-fetch-xhr.md` | 请求对象状态、Header 顺序、body 编码、XHR/WebSocket 状态机 |
| `crypto/ArrayBuffer/DataView/TypedArray/TextEncoder` | `crypto-binary.md` | 字节内容、buffer 共享、编码、subtle Promise、随机填充 |
| `Event/EventTarget/MouseEvent/TouchEvent/KeyboardEvent` | `event-input.md` | 事件对象字段、target/currentTarget、传播、输入内容 |
| `Worker/MessageEvent/MessageChannel/MessagePort/BroadcastChannel` | `worker-message.md` | 消息 data、source/ports、structured clone、transferable、异步投递 |
| `performance/PerformanceObserver/MutationObserver/timer` | `performance-timing.md` | 时间源、entry 内容、observer record、microtask/timer 顺序 |
| `Permissions/Battery/NetworkInformation/Clipboard/Notification` | `permissions-device.md` | 权限状态、设备状态、MediaQueryList、screen orientation |
| 指纹面总判断 | `fingerprint-overview.md` | 指纹对象的内容来源和最小建模原则 |
| `canvas/2d/ImageData/TextMetrics/WebGL` | `canvas-webgl.md` | 绘制状态、像素输出、WebGL 参数、shader/program 对象 |
| `AudioContext/OfflineAudioContext/AudioNode/AudioBuffer` | `audio-fingerprint.md` | 音频节点图、AudioParam、离线渲染、sample 数组 |
| `getComputedStyle/CSSStyleDeclaration/FontFace/document.fonts/DOMRect` | `css-layout-font.md` | computed style、字体加载、布局尺寸、observer entry |

## 读取原则

读对象文档时，只取它的内容语义。遇到流程、证据、目标集合和验证问题，回到 skill，不在知识库里找答案。
