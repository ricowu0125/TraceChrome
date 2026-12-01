# Crypto / 编码 / 二进制

## 对象语义

二进制对象的核心是字节内容、buffer 共享关系、offset/length、编码边界和异步 Promise。不能把 TypedArray、ArrayBuffer、DataView、Blob、subtle 结果混成普通数组或字符串。

## ArrayBuffer / TypedArray

内部状态：

- 底层字节 buffer
- `byteLength`
- TypedArray 的 `byteOffset/byteLength/length`
- 元素类型和字节宽度

规则：

- TypedArray 多次读取 `.buffer` 应回到同一底层 ArrayBuffer。
- `subarray` 共享 buffer，`slice` 通常复制内容。
- 写 TypedArray 元素会改变底层 buffer。
- `Uint8Array`、`Uint16Array`、`Uint32Array` 等的元素宽度不同。
- BigInt typed array 的元素是 BigInt，不是 Number。

## DataView

- DataView 绑定 ArrayBuffer、byteOffset、byteLength。
- `getUint16/getUint32/...` 必须按 offset 和 littleEndian 读取。
- `set...` 会写回底层 buffer。
- 越界应抛对应异常外观。

## TextEncoder / TextDecoder

- `TextEncoder.encode(str)` 返回 Uint8Array。
- `encodeInto(str, dest)` 写入调用方提供的 Uint8Array，并返回 `{ read, written }`。
- `TextDecoder.decode(input, options)` 从字节按编码产出字符串。
- fatal/stream 选项影响错误处理和状态。
- 不要隐式用 Node Buffer 外观暴露给目标 JS。

## atob / btoa / hex / URL 编码

- base64 输入输出是字符串，但内容边界是字节。
- Unicode 字符串直接 btoa 可能报错；不要用 UTF-8 结果替代浏览器语义。
- hex 字符串、base64、ArrayBuffer 之间转换要明确字节顺序。

## crypto

- `crypto.getRandomValues(typedArray)` 原地填充，并返回同一个 typedArray。
- 只能接受整数 TypedArray，不接受普通数组。
- `randomUUID()` 返回 UUID 字符串。
- `crypto.subtle.*` 返回 Promise。
- `digest` resolve ArrayBuffer；`importKey` resolve CryptoKey；encrypt/decrypt/sign/verify 按算法返回 ArrayBuffer 或 boolean。

## Blob / transferable

- Blob 和 File 的字节内容应可转成 ArrayBuffer/text。
- Worker postMessage 传递 ArrayBuffer 时，transferable 会影响发送方 buffer 状态。
- structured clone 会复制数据或转移所有权，不是简单引用赋值。

## 身份和一致性约束

- TypedArray、DataView、ArrayBuffer 的 buffer/offset/length 必须一致。
- 同一个二进制 payload 进入 hash、请求 body、Worker message 时，字节内容要同源。
- Blob.arrayBuffer 得到的内容应与 Blob.text 的编码结果可解释。

## 空壳风险

- `getRandomValues` 返回新数组或固定字符串。
- `TextEncoder.encode` 返回普通数组。
- subtle 方法同步返回值。
- ArrayBuffer 长度和 TypedArray length/byteLength 不一致。
- DataView 忽略 littleEndian。
