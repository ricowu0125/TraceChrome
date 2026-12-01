# 滑块与旋转验证码 workflow

本文用于 `slider_puzzle`、`rotate_slider`、`track_only` 和滑块 + 行为 proof 混合题。

## 题型细分

```text
slider_puzzle:
  背景图 + 缺口 + 小块，答案是水平 offset。

rotate_slider:
  旋转图片 + 轨道，答案是角度或映射后的 offset。

track_only:
  无明显图片答案，核心是行为轨迹、速度和事件序列。

hybrid_slider:
  offset/angle + 轨迹 proof + 签名/加密/指纹 token。
```

## 必须采集的尺寸

不要假设轨道宽度。必须从当前 JS / DOM / trace / 题面中确认：

```text
track_width
slider_width
max_offset = track_width - slider_width
captcha_image_natural_width
captcha_image_rendered_width
captcha_image_height
start_x / start_y
end_x / end_y
devicePixelRatio
CSS transform / zoom
```

如果 proof 用自然图坐标，而 DOM 事件用渲染坐标，必须显式记录换算关系。

## 图片答案层

`slider_puzzle` 输出：

```json
{
  "type": "slider_puzzle",
  "offset": 142,
  "target_x": 150,
  "coordinate_space": "natural_image_px",
  "confidence": 0.86
}
```

`rotate_slider` 输出：

```json
{
  "type": "rotate_slider",
  "angle": 181.0,
  "angle_semantics": "clockwise_correction",
  "offset": 110,
  "coordinate_space": "track_px",
  "max_offset": 219,
  "confidence": 0.82
}
```

必须区分：

```text
current_angle        当前图片偏转角
correction_angle     需要顺时针/逆时针校正的角
offset               轨道拖动距离
```

方向不明时，不要自动提交；先人工核对或用失败样本校准。

## 行为 proof 层

常见 proof 字段：

```text
ht / wt              图片高度和宽度
bw / sw              block/slider 宽度与轨道宽度
mw                   最大或目标移动距离
list                 轨迹点
track                鼠标/触摸轨迹
touchList            页面交互事件摘要
ii / nonce           实例或随机字段
rec / fpt            运行时采集记录和脚本路径
```

offset 正确但 proof 不合理仍会失败。必须调试确认：

```text
点数量级
总耗时
首点和终点
速度曲线
是否有停顿
是否有轻微抖动
是否有过冲 / 回退
事件 target 是否命中滑块
proof 字段和提交 body 同轮
```

## 轨迹生成要求

默认不要逐毫秒复制 trace。应生成同类形态：

```text
slider_puzzle:
  ease-out 加速后减速，末端轻微抖动，可有短 hold。

rotate_slider:
  平滑线性或轻微 ease，避免使用拼图滑块的复杂上下抖动模板。

track_only:
  按当前产品证据对齐事件类型、点数量级和总耗时，不先猜图片答案。
```

轨迹指标建议写入 artifact：

```text
point_count
duration_ms
distance
avg_speed
max_speed
jitter_px
overshoot_px
backtrack_count
hold_ms
endpoint_error_px
```

## 滑动距离映射校准

本分支只解决 `vision gap_x/target_x/angle -> drag_dx` 的换算，不解决会话、token、签名、环境或业务放行问题。未知失败不得默认进入本分支。

只有同时满足以下条件才启用：

```text
同轮状态、Cookie、st/nonce、token 时效、初始化和提交接口已排除明显问题
视觉 API 能稳定识别当前题面的 gap_x / target_x / angle
proof 已确认由当前目标 JS 生成，不是手写拼字段
trace 中存在同轮成功样本，且能提取图片、DOM layout、真实拖动起止点和成功提交响应
失败响应、请求边界差异或多 offset 对照指向 answer / 距离 / 坐标换算 / 轨迹，而不是签名、会话或业务注入
```

成功 trace 的真实拖动终点可作为当前样本的 `drag_dx` 真值，用于校准距离映射；不得逐点、逐毫秒复用 trace 轨迹。建议按 `provider + sdk_version + challenge_type + layout` 分组，多次 trace 覆盖左/中/右缺口位置。

样本建议记录：

```json
{
  "gap_x": 143,
  "gap_semantics": "left_edge|center|slider_center",
  "image_natural_width": 300,
  "image_rendered_width": 290,
  "track_width": 290,
  "slider_width": 48,
  "max_offset": 242,
  "start_x": 660,
  "end_x": 803,
  "drag_dx": 143,
  "point_count": 96,
  "duration_ms": 1450,
  "success": true,
  "source_refs": []
}
```

映射优先级：

```text
1. 先从目标 JS / DOM / 题面配置中找明确换算公式。
2. 没有公式时，用成功 trace 样本校准 drag_dx = a * gap_x + b。
3. 多个成功样本显示右侧或边界残差系统性变化时，才考虑动态比例、多段线性、单调拟合或 lookup table。
4. 样本不足时只把映射作为候选，不写成产品固定规则。
```

退出条件：

```text
2-3 个不同 offset 或映射模型仍失败，停止调比例，回到失败归因树
响应码、错误文案或 body 边界摘要差异不随 offset 变化，停止看距离，查会话 / proof / 签名 / 环境
当前题型、SDK 版本、layout、track_width 与 trace 样本不一致，不复用该映射
视觉 gap_x 本身不稳定，先修视觉识别，不拟合映射
```

## DOM / 事件要求

滑块任务优先检查：

```text
getBoundingClientRect
clientWidth / clientHeight
offsetWidth / offsetHeight
scrollWidth / scrollHeight
style.left / style.transform
classList / dataset
mousedown / mousemove / mouseup
pointerdown / pointermove / pointerup
touchstart / touchmove / touchend
event.button / buttons / clientX / clientY / pageX / pageY
preventDefault / stopPropagation
```

只有 proof 或请求边界差异证明事件进入校验字段时，才补轨迹细节。

## 失败优先级

滑块失败按此顺序排查：

```text
1. 是否同轮题面、st、session、cookie。
2. offset / angle 是否正确，坐标系是否换算错。
3. 轨道宽度和滑块宽度是否正确。
4. 事件 target 和 DOM layout 是否命中。
5. proof 字段是否完整，点数量级是否合理。
6. proof 是否由当前目标 JS 生成，而不是手写拼字段。
7. token 是否过期或被消费。
8. 后续业务是否还需要签名 / 加密 / 指纹。
```

看到 `验证失败`、`16807`、`invalid track`、`risk reject` 时，优先定位当前层级，不要直接补 canvas/WebGL。
