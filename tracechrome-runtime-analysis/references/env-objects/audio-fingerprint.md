# Audio 指纹

## 对象语义

Web Audio 是上下文、节点图、AudioParam、时间线和渲染 buffer 的组合。音频指纹输出通常来自离线渲染后的 AudioBuffer 或 analyser 写入数组。

## AudioContext 状态

维护：

- `sampleRate`
- `currentTime`
- `state`
- `destination`
- 创建的节点列表
- resume/suspend/close 状态

`state` 变化会影响方法行为和事件。`currentTime` 与时间源相关，不能完全随机。

## OfflineAudioContext 状态

维护：

- channel count
- length
- sampleRate
- 节点图
- rendering started/finished 状态
- rendered AudioBuffer
- `oncomplete`

`startRendering()` 返回 Promise；完成后 resolve AudioBuffer，并可触发 complete 事件。

## AudioNode / AudioParam

AudioNode 维护：

- 所属 context
- 输入输出数量
- channelCount/channelMode/channelInterpretation
- 连接关系

AudioParam 维护：

- `value`
- automation event 列表
- setValue/ramp 等时间线

`oscillator.frequency`、compressor 参数等都是 AudioParam 对象，不是数字。

## 渲染和数组输出

- `AudioBuffer` 维护 channels、length、sampleRate 和每个 channel 的 Float32Array。
- `getChannelData(i)` 返回 Float32Array，内容与 buffer 状态同源。
- `copyFromChannel/copyToChannel` 读写调用方数组。
- `AnalyserNode.getFloatFrequencyData/getByteFrequencyData` 写入传入数组。

## 身份和一致性约束

- `node.context === audioCtx`。
- `audioCtx.destination.context === audioCtx`。
- connect/disconnect 改变节点图。
- Offline rendering 结果由节点图、参数和时间线派生。
- 同一 AudioBuffer 的 channel data 多次读取应保持同一内容，除非被写入修改。

## 空壳风险

- `startRendering` 同步返回普通数组。
- `getChannelData` 返回普通数组。
- AudioParam 直接是数字。
- 所有 node 共用一个空对象，缺 context 和连接关系。
- analyser 方法返回数组，而不是写入传入数组。
