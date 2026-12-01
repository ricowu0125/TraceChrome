# Performance / Timing / Observer

## 对象语义

performance 和 observer 是时间源、entry 列表、异步 record 队列和回调调度系统。它们的内容要能解释时间差、资源条目、observer 回调和事件时间戳。

## 时间状态模型

维护：

- `timeOrigin`
- 当前 monotonic time
- `performance.now()` 调用序列
- event `timeStamp` 来源
- timer id 和队列
- microtask 队列

`now()` 不应永远固定不变；多次调用的差值如果被目标读取，要能保持递增或符合当前样本。

## PerformanceEntry

entry 至少维护：

- `name`
- `entryType`
- `startTime`
- `duration`

Navigation/Resource/Paint 等子类再维护对应字段。`getEntries()`、`getEntriesByType(type)`、`getEntriesByName(name)` 从同一 entry store 派生。

## PerformanceObserver

每个 observer 维护：

- callback
- observed entryTypes
- pending records
- connected/disconnected 状态

`observe()` 注册类型，entry 产生后异步进入 records；`takeRecords()` 返回并清空 pending records；`disconnect()` 停止接收。

## Mutation / Resize / Intersection Observer

MutationObserver record：

- `type`
- `target`
- `addedNodes/removedNodes`
- `attributeName/oldValue`

ResizeObserver entry：

- `target`
- `contentRect`
- `borderBoxSize/contentBoxSize/devicePixelContentBoxSize`

IntersectionObserver entry：

- `target`
- `boundingClientRect`
- `intersectionRect`
- `rootBounds`
- `intersectionRatio`
- `isIntersecting`
- `time`

这些 entry 的 `target` 必须是真实 DOM 节点身份。

## 任务队列语义

- Promise.then 和 queueMicrotask 属于 microtask。
- setTimeout/setInterval 属于 timer 队列。
- observer callback、Worker message、event dispatch 的顺序要来自同一调度模型。
- timer id 要可清理，clear 后不应继续触发。

## 身份和一致性约束

- event `timeStamp` 与 performance 时间源不能明显冲突。
- resource timing 中的 URL 应与资源/request 对象一致。
- observer entry 的 target、rect、time 与 DOM/layout 状态一致。

## 空壳风险

- `performance.now()` 每次固定返回 0。
- `getEntriesByType` 永远空数组，但目标读取资源 timing。
- observer `observe` 空函数，callback 永不触发。
- `takeRecords()` 不消费 records。
- timer 和 microtask 顺序颠倒。
