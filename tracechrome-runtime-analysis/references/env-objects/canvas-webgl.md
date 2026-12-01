# Canvas / WebGL

## 对象语义

Canvas 是带尺寸、绘制状态和输出方法的元素；2D context 是绘制状态机；WebGL context 是 GPU-like 状态机。输出 base64、像素数组、TextMetrics、WebGL 参数都应由上下文状态派生。

## Canvas 元素状态

维护：

- `width/height`
- 所属 document/window
- 2D context 实例
- WebGL/WebGL2 context 实例
- bitmap 内容或固定输出状态
- `toDataURL/toBlob` 输出策略

改变 `canvas.width/height` 通常会重置绘制内容和 context 状态。

## Canvas 2D 状态

维护：

- 当前 path
- transform
- fill/stroke style
- font/textAlign/textBaseline
- globalAlpha/globalCompositeOperation
- lineWidth/lineCap/lineJoin
- shadow 状态
- 绘制命令序列或最终 bitmap

`fillText/strokeText/drawImage/fillRect/arc` 等调用改变 bitmap 或命令序列。`getImageData` 返回 ImageData，`toDataURL` 从 bitmap/固定输出状态派生。

## TextMetrics / ImageData

- `measureText(text)` 返回 TextMetrics 对象，不是数字。
- TextMetrics 的 `width` 与 text、font、字体状态相关。
- `getImageData(x,y,w,h)` 返回 ImageData，含 `width/height/data`。
- `ImageData.data` 是 Uint8ClampedArray，长度应为 `width * height * 4`。

## WebGL 状态

维护：

- context attributes
- enabled capabilities
- viewport
- clearColor
- current program
- bound buffers/textures/framebuffers
- shader/program 对象表
- uniform/attrib location 表
- supported extensions
- parameter table

`getParameter(enum)` 应按 parameter table 返回对应类型：number、boolean、string、typed array 或对象。不要所有 enum 返回同一个值。

## Shader / Program / Buffer 语义

- `createShader` 返回 shader 对象，属于当前 context。
- `shaderSource` 绑定源码，`compileShader` 改变 compile 状态。
- `getShaderParameter` 和 `getShaderInfoLog` 从 shader 状态派生。
- program attach/link/use 维护 program 状态。
- `getUniformLocation` 返回 location 对象，属于 program 和 context。

## readPixels / TypedArray

- `readPixels` 写入调用方传入的 TypedArray，不是返回数组。
- 写入长度、格式、类型要和 width/height/format/type 能解释。
- WebGL 输出如果进入 hash，TypedArray 内容和后续请求/Worker 字节应一致。

## 身份和一致性约束

- `ctx.canvas === canvas`。
- WebGL 对象只能在所属 context 下有效。
- `getSupportedExtensions()` 与 `getExtension(name)` 返回内容一致。
- canvas 字体测量与 CSS/font 状态同源。

## 空壳风险

- `getContext` 返回 `{}`。
- `toDataURL` 固定字符串，但 `getImageData` 和绘制状态不存在。
- `measureText` 返回普通数字。
- WebGL enum 全部返回 vendor 字符串。
- `readPixels` 返回新数组，不写入传入 buffer。
