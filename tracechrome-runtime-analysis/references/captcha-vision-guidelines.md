# 验证码视觉 API 规范

视觉 API 只处理图片、音频或题面理解层，不处理 token、Cookie、session、proof、签名、加密和业务放行。

## 输出 schema

统一要求 strict JSON：

```json
{
  "type": "slider_puzzle",
  "answer": {
    "offset": null,
    "target_x": null,
    "bbox": null,
    "angle": null,
    "angle_semantics": null,
    "points": [],
    "grid_indices": [],
    "text": null
  },
  "coordinate_space": "image_px",
  "confidence": 0.0,
  "needs_human_check": false,
  "missing_info": [],
  "reason": ""
}
```

兼容旧脚本时，可接受顶层 `offset/angle/points/grid_indices`，但进入 `answer.json` 前应规范化。

## 坐标系

必须标明：

```text
image_px              原始图片坐标
rendered_image_px     页面渲染图片坐标
element_local_px      元素局部坐标
viewport_px           clientX/clientY
track_px              滑块轨道距离
grid_index            宫格编号
```

不明确坐标系时，不得直接提交。

## 置信度

```text
confidence >= 0.80:
  可自动提交，但失败后要保存样本。

0.50 <= confidence < 0.80:
  可用于候选，优先人工核对或 retry。

confidence < 0.50:
  不自动提交，记录 missing_info。
```

产品明确高风险或失败代价高时，提高阈值。

## Prompt 原则

推荐写成中性的图像几何/目标识别任务：

```text
Horizontal image-alignment task.
Rotation image-alignment task.
Click the requested objects in order.
Select grid cells matching the prompt.
```

不要要求模型生成 token、proof、签名、Cookie 或安全策略判断结论。

## 旋转题

必须要求模型区分：

```text
current_angle
clockwise_correction
counterclockwise_correction
```

如果模型只返回 `angle`，默认不明确；必须在 `reason` 或字段 `angle_semantics` 中说明。方向未明时，先人工校准。

## 点选题

必须要求：

```text
ordered points
label
coordinate_space
reference image
```

如果题面文字在另一张图或 DOM 文本中，必须把提示文本和图片一起提供给视觉模型。

## 宫格题

必须要求：

```text
rows
cols
index_base
grid_indices
cell center points
```

不清楚编号方式时，输出点坐标，不直接输出 index。

## fallback

视觉失败时：

```text
1. 保存原图和 sheet。
2. 记录模型、base、错误、missing_info。
3. 尝试更中性的 prompt 或更完整题面。
4. 对 slider 可用规则/PIL 辅助。
5. 对高风险提交，低置信度转人工 offset/points。
```

不要用临时硬编码答案掩盖视觉失败。
