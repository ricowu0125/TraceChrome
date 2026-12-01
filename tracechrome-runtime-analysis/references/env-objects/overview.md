# 补环境对象内容语义库

这份知识库给 AI 使用，只回答一个问题：当 skill 已经确认某个 DOM/BOM/Web API 对象需要补时，这个对象的“内容和内部语义”应该怎么建模。

它不负责补环境流程、证据门槛、执行层选择、代码组织或交付规则；这些由 `tracechrome-runtime-analysis` 负责。

## 使用方式

AI 按 skill 走到“准备补某个对象”之后，再读对应知识库文件。知识库只提供对象级语义：

- 对象本质是什么状态机或数据结构
- code.js 里应维护什么内部状态
- 字段应该如何从内部状态派生
- 写入、调用和异步回调后状态怎么变化
- 方法返回对象里面还应有哪些内容
- 多次读取、父子引用、source/ports/owner 等身份关系如何保持一致
- 哪些写法属于空壳或错语义

## MDN 对照边界

MDN 只作为 Web API 形状参考：接口名、继承、方法、返回对象、事件、Promise、异常和集合语义。MDN 不提供当前目标的真实值，也不决定是否需要补某个对象。

常用入口：

- Web API 总览：https://developer.mozilla.org/zh-CN/docs/Web/API
- Canvas API：https://developer.mozilla.org/zh-CN/docs/Web/API/Canvas_API
- WebGL API：https://developer.mozilla.org/zh-CN/docs/Web/API/WebGL_API
- Web Audio API：https://developer.mozilla.org/zh-CN/docs/Web/API/Web_Audio_API
- CSS Font Loading API：https://developer.mozilla.org/zh-CN/docs/Web/API/CSS_Font_Loading_API

## 文件分组

基础宿主对象：

- `window.md`
- `document.md`
- `location.md`
- `screen.md`
- `iframe.md`
- `storage.md`
- `navigator.md`
- `navigator-subobjects.md`

DOM 内容结构：

- `dom-node-element.md`
- `dom-collections.md`

请求、二进制和异步：

- `network-fetch-xhr.md`
- `crypto-binary.md`
- `event-input.md`
- `worker-message.md`
- `performance-timing.md`
- `permissions-device.md`

指纹内容：

- `fingerprint-overview.md`
- `canvas-webgl.md`
- `audio-fingerprint.md`
- `css-layout-font.md`

## 文档写法标准

每个对象文档优先使用这些章节：

- 对象语义
- 内部状态模型
- 字段派生规则
- 写入和方法语义
- 返回对象规则
- 身份和一致性约束
- 空壳风险

不要在对象文档里重复 skill 的流程和硬约束。
