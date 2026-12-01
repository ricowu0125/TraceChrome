# 点选、宫格、文字、行为验证码 workflow

本文覆盖非滑块类验证码：点选、文字点选、顺序点选、宫格选择、图标匹配、目标物点击、OCR 输入、音频验证码、隐形和纯行为 challenge。

## 点选类

题型：

```text
click
text_click
order_click
icon_match
object_click
```

必须记录：

```text
基准图片路径
图片 natural/rendered 尺寸
坐标基准：image_px / viewport_px / element_local_px
点击顺序
每个点 label
提交 proof 字段
```

视觉输出示例：

```json
{
  "type": "order_click",
  "points": [
    {"x": 81, "y": 42, "label": "车"},
    {"x": 126, "y": 97, "label": "灯"}
  ],
  "coordinate_space": "image_px",
  "confidence": 0.87
}
```

提交前必须按 DOM 渲染比例换算到事件坐标。不要把图片坐标直接当 `clientX/clientY`。

## 宫格类

题型：

```text
grid_select
multi_grid
nine_grid
```

必须确认：

```text
行列数
格子编号从 0 还是 1 开始
编号顺序是 row-major 还是其它
是否需要点击中心点还是提交 index
是否有随机 padding / gap
```

视觉输出示例：

```json
{
  "type": "grid_select",
  "grid": {"rows": 3, "cols": 3, "index_base": 0},
  "grid_indices": [1, 5, 7],
  "points": [
    {"x": 150, "y": 50, "label": "cell_1"}
  ],
  "confidence": 0.91
}
```

## OCR / 音频 / 外部二次验证

`ocr_text` 可以由 OCR 或视觉返回文本，但必须记录大小写、空格、干扰线和语言。

`audio` 只记录为音频题型和人工/ASR边界；如果没有可靠 ASR 流程，不要伪造答案。

`sms_email_manual` 是流程边界，不应写自动 solver。应记录：

```text
外部验证类型
触发接口
阻塞响应
是否可继续补前置参数
需要用户输入的位置
```

## 行为 / 隐形 challenge

题型：

```text
behavior_only
invisible
```

特点是没有可见图片答案，重点在：

```text
页面停留
鼠标移动
键盘输入
焦点切换
滚动
触摸
设备指纹
storage/cookie 状态
worker / wasm / sensor
```

处理顺序：

```text
1. 先确认是否真的没有题面。
2. 定位 proof 生成入口和请求边界。
3. 确认哪些事件或指纹进入 proof。
4. 只补已进入 proof 的事件字段。
5. 真实提交验证，失败后按 proof 差异归因。
```

不要为了“像真人”盲目生成大量事件。事件必须服务于目标 proof 字段。

## 事件点击要求

点选/宫格常见事件顺序：

```text
mousemove? → mousedown → mouseup → click
pointerdown → pointerup
touchstart → touchend
```

是否需要 `mousemove`、`pointer` 或 `touch` 必须由当前产品证据决定。

关键字段：

```text
clientX / clientY
pageX / pageY
screenX / screenY
target / currentTarget
button / buttons
isTrusted 外观
timeStamp
preventDefault / stopPropagation
```

`isTrusted` 通常不可手写成 true；如果目标检测该字段，必须按当前执行层可实现性和 trace 外观定性，不能简单造假。

## 失败排查

```text
点选坐标错:
  查图片坐标系、缩放、CSS transform、设备像素比。

顺序错:
  查提示文字、标签映射和提交顺序。

宫格错:
  查 index base、row/col、gap、是否提交中心点。

行为题失败:
  查 proof 是否包含事件、指纹、时间、storage、worker 状态。

拿 token 后业务不放行:
  查 token 注入、同轮状态、签名、加密、cookie。
```
