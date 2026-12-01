# screen / visualViewport

## 对象语义

screen、window metrics、visualViewport 和 orientation 是一组尺寸/显示状态，不是孤立数字。目标读取其中任意字段时，都可能和其它尺寸字段互相校验。

## 内部状态模型

维护一份显示状态：

- physical screen：`width/height/availWidth/availHeight`
- color：`colorDepth/pixelDepth`
- window metrics：`innerWidth/innerHeight/outerWidth/outerHeight`
- pixel ratio：`devicePixelRatio`
- viewport：`visualViewport.width/height/scale/offsetLeft/offsetTop/pageLeft/pageTop`
- orientation：`type/angle`
- resize/orientation listener 表

## 字段派生规则

- `screen.width/height` 与 orientation 的横竖屏状态应合理。
- `availWidth/availHeight` 不应大于 `width/height`，除非当前环境确实如此。
- `innerWidth/innerHeight` 与 `visualViewport.width/height/scale` 应可解释。
- `outerWidth/outerHeight` 通常不小于 inner 尺寸。
- `devicePixelRatio` 影响 CSS px 与物理 px 的关系。
- `screen.orientation.type` 和 `angle` 应成对变化。

## 方法和事件语义

- `matchMedia` 中的 width/height/resolution/orientation 查询应基于同一显示状态。
- `screen.orientation.addEventListener('change')` 使用 EventTarget 语义。
- `visualViewport.addEventListener('resize'/'scroll')` 也应共享 EventTarget 语义。
- 尺寸变化后再读取字段必须反映新状态。

## 身份和一致性约束

- `window.screen === screen` 应由所属 window 统一持有。
- 多次读取 `screen.orientation` 是否同一对象，要与状态模型一致。
- iframe 子 window 可以有独立 viewport，也可能复用主 screen；不要默认全部同一对象。
- layout、canvas、font 测量用到的尺寸应和这里同源。

## 空壳风险

- 随便写一组常见分辨率，和 viewport/layout 不一致。
- `screen.orientation` 是普通字符串。
- `matchMedia` 返回 boolean。
- resize 后只改 `innerWidth`，不改 visualViewport 或 media query 结果。
