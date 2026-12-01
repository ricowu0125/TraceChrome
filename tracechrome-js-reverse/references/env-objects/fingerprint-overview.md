# 指纹内容总纲

## 对象语义

指纹内容不是一组固定值，而是由浏览器 profile、图形/音频/字体/layout 状态、权限设备状态和调用顺序共同产生的输出。知识库只描述这些输出对象如何建模。

## 内容状态来源

指纹相关状态通常包括：

- 浏览器身份 profile：navigator、screen、window metrics
- 图形状态：canvas 2D 绘制状态、WebGL context 状态
- 音频状态：AudioContext、节点图、AudioParam、渲染 buffer
- 字体和布局：computed style、FontFaceSet、DOMRect、TextMetrics
- 设备和权限：media、clipboard、battery、network、orientation
- 时间和调度：performance.now、requestAnimationFrame、observer callback

这些状态之间不能互相矛盾。例如字体状态会影响 canvas `measureText`，viewport 会影响 layout rect，WebGL 参数应属于同一渲染 profile。

## 输出建模原则

- 输出是方法调用和内部状态的结果，不是孤立常量。
- 如果输出固定为样本值，也要保留生成它的输入状态说明：调用参数、对象身份、前置写入、输出类型。
- 像素、音频 sample、字体宽度、WebGL 参数数组都要保持类型正确：字符串、TypedArray、ArrayBuffer、Float32Array、DOMRect、TextMetrics 等不能混用。
- 多次读取同一上下文状态时，应稳定；重置上下文或改变尺寸后，输出应变化或清空。

## 关联对象

- Canvas 2D 与 CSS Font/Layout 关联。
- WebGL 与 screen/GPU profile/TypedArray 关联。
- Audio 与 performance/timer/Promise 关联。
- FontFaceSet 与 document、layout、canvas text 关联。
- mediaDevices 与 permissions、navigator、device profile 关联。

## 空壳风险

- 只返回一串固定 canvas base64，但 canvas 尺寸、绘制状态、字体状态不存在。
- WebGL vendor/renderer 单点补了，其它 limits/extensions/shader 状态矛盾。
- audio rendering 返回普通数组，不是 AudioBuffer/Float32Array。
- 字体列表存在，但 `measureText/getBoundingClientRect` 与字体状态无关。
