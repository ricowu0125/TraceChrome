# Worker / Message

## 对象语义

Worker 和 MessagePort 是异步消息通道。核心内容是独立全局上下文、消息队列、MessageEvent 内容、structured clone、transferable 和 source/ports 身份关系。

## Worker 状态模型

每个 Worker 维护：

- worker 脚本 URL 或固定脚本身份
- worker 内部 global scope
- 主线程到 worker 的消息队列
- worker 到主线程的消息队列
- listener / `onmessage` / `onerror`
- 关闭/终止状态

Worker 内部 `self` 是 WorkerGlobalScope，不是主 window；通常没有 document。

## Worker 内部全局

Worker 内部至少按需要维护：

- `self`
- `location`
- `navigator`
- `crypto`
- `performance`
- timer / Promise / microtask
- `postMessage`
- `importScripts`

这些对象与主 window 可能共享 profile，但不是同一对象身份。

## MessageEvent 内容

MessageEvent 维护：

- `data`
- `origin`
- `lastEventId`
- `source`
- `ports`

`data` 可以是字符串、对象、ArrayBuffer、TypedArray、Blob 等。对象内容不能只 mock 顶层字段，目标继续读取的子对象也要保留。

## structured clone / transferable

- 普通对象按 structured clone 复制可克隆内容。
- 函数、DOM 节点等不可克隆内容应报错或被拒绝。
- ArrayBuffer 作为 transferable 传递后，发送方 buffer 可能 detached。
- MessagePort transfer 后，端口所有权和可用状态要改变。

## MessageChannel / MessagePort

每个 MessageChannel 维护：

- `port1`
- `port2`
- 两端消息队列
- `onmessage`
- listener 表
- started/closed 状态

`port1.postMessage(data)` 应异步投递到 `port2`，反之亦然。`close()` 后不再派发。

## 证据优先与最小链路

Worker / MessagePort 的目标不是实现完整浏览器消息系统，而是让当前目标链路走到目标产出边界。只实现由 `jscall` / `TraceChrome trace` / event/message 证据证明参与目标产出的消息路径。

禁止：

- 手写猜测式全局消息队列。
- 用 `localDeliver`、同步直接调用 listener 或普通函数回调冒充异步消息派发。
- 伪造 `MessageEvent.source`、`MessageEvent.ports` 或双端 port 身份关系。
- 把 Worker 内 `self` 指向主 window。
- 为了让脚本继续跑而忽略 structured clone、transferable、start/close 状态和消息顺序。

证据不足时，只记录缺口和当前阻塞点；不得把猜测式消息模型写入交付版。

## BroadcastChannel / SharedWorker / ServiceWorker

- BroadcastChannel 按 channel name 分组广播。
- SharedWorker 的 `port` 是 MessagePort 语义。
- ServiceWorker 的 `controller/ready/register` 组合是状态和 Promise，不是普通对象。

## 身份和一致性约束

- `event.source` 应指向消息来源对象。
- `event.ports` 中的 port 应是实际可通信端口。
- Worker 返回的对象如果进入目标参数，后续读取应保持同一内容结构。
- Worker message 时序要和 Promise/microtask/timer 队列一致。

## 空壳风险

- Worker 构造器存在，但 `postMessage` 不投递任何消息。
- `postMessage` 同步直接调用另一端回调，导致 Promise/microtask/timer 顺序偏移。
- `MessageEvent.data` 是空对象，缺目标实际字段。
- `MessageEvent.source`、`origin` 或 `ports` 与真实消息来源不一致。
- Worker 内 `self` 直接指向主 window。
- ArrayBuffer transfer 后状态不变。
- MessagePort 没有 start/close 和双端关系。
