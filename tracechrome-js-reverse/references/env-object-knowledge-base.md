# 补环境对象内容语义库桥接

## 使用边界

本 skill 的 canonical 对象语义库位于：

```text
references/env-objects/
```

先读取 `references/env-objects/index.md`，再定向读取对象文件。外部知识库或 MDN 只在内置库缺少对应对象、用户明确要求对照或需要更新内置语义时作为补充，不得成为任务运行依赖。

该知识库只在具体 DOM/BOM/Web API 对象已经被确认需要补入或修复时读取。确认条件必须同时满足：
- 对象或方法已由 rtproxy.js、本地异常、分支差异、产物差异或请求 diff 形成候选
- 候选位于当前目标集合相关链路
- 匹配当前目标的 `trace_root/` 已提供真实存在性、缺失外观、真值、descriptor、prototype、异常外观、事件/Worker 行为或请求边界证据

该知识库只辅助回答对象内部状态和语义建模问题，例如：
- 字段派生、写入后读取、内部状态更新
- 方法入参、返回对象和副作用
- DOM 节点、集合对象、事件对象、Worker/Message 对象的身份一致性
- 只补 native-like 外观、constructor、prototype 或 descriptor 后仍可能缺失的内容、行为、状态和时序语义

该知识库不负责：
- 是否进入补环境
- 是否属于目标集合
- 当前目标的真实字段值、descriptor、异常外观、事件顺序或请求边界
- rtproxy.js profile、run 命名、trace_index 查询
- `code.js` 结构、native `toString`、VMP 禁区、批次推进、进展清单和最终验证

## 读取方式

先读取内置知识库的 `index.md`，再按已确认对象定向读取对应文件。不要一次性读取整库。

常见映射：
- `window` / global aliases：`window.md`
- `document`：`document.md`
- DOM node / element：`dom-node-element.md`
- DOM collections：`dom-collections.md`
- `location` / URL：`location.md`
- `navigator` 基础字段：`navigator.md`
- `navigator.connection`、permissions、device 子对象：`navigator-subobjects.md`、`permissions-device.md`
- `screen`：`screen.md`
- storage / cookie-like 状态：`storage.md`
- fetch / XHR / Headers / Request：`network-fetch-xhr.md`
- event / input：`event-input.md`
- Worker / MessageEvent / MessagePort：`worker-message.md`
- iframe / cross-context：`iframe.md`
- performance / timing：`performance-timing.md`
- canvas / WebGL：`canvas-webgl.md`
- audio fingerprint：`audio-fingerprint.md`
- crypto / binary：`crypto-binary.md`
- CSS / layout / font：`css-layout-font.md`
- fingerprint 总览：`fingerprint-overview.md`

读取后必须回写到 `补环境进展清单.md` 或 `param_info.md`：
- 读取的知识库文件
- 对应目标对象
- 读取原因
- 当前目标 `trace_root/` 真值位置
- 采用了哪些语义约束
- 哪些内容只是通用提示，未写入 `code.js`

## 冲突处理

- skill 与知识库冲突时，以 skill 为准。
- 当前目标证据与知识库通用语义冲突时，以当前目标证据为准，并把知识库语义降级为提示。
- 知识库缺少某个对象时，不得因此扩大补环境范围；按 skill 规则记录缺口或只用 MDN 对照 API 形状。
- 知识库中出现的通用对象、字段或指纹面不能直接变成补丁目标；仍必须先由 rtproxy.js 候选和匹配当前目标的 `trace_root/` 证据证明进入目标集合相关链路。
