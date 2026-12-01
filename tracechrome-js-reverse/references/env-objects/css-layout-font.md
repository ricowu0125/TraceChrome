# CSS / Layout / Font

## 对象语义

CSS、layout 和 font 内容由元素样式状态、computed style、字体加载状态、viewport、DOM 树和测量方法共同产生。它们不只是若干宽高数字。

## CSSStyleDeclaration

内部状态：

- property map
- priority map
- property 顺序
- `cssText`
- 所属元素或 computed snapshot

规则：

- `getPropertyValue(name)` 从 property map 派生。
- `setProperty(name, value, priority)` 修改 property 和 `cssText`。
- `removeProperty(name)` 返回旧值并删除。
- 索引项、length、枚举顺序来自 property 顺序。
- inline style 和 computed style 不是同一对象。

## getComputedStyle

computed style 状态来自：

- inline style
- 默认样式
- stylesheet
- viewport/media query
- pseudo element 参数
- document/font 状态

返回对象应是只读或近似只读的 CSSStyleDeclaration 语义对象。`width/display/visibility/font/transform` 等字段要能和 layout/font 状态解释。

## DOMRect / layout metrics

DOMRect 维护：

- `x/y`
- `width/height`
- `top/right/bottom/left`

派生规则：

- `left = x`
- `top = y`
- `right = x + width`
- `bottom = y + height`

元素的 `client/offset/scroll` 尺寸、`getBoundingClientRect`、ResizeObserver entry 要来自同一 layout 状态。

## FontFace / FontFaceSet

FontFace 维护：

- `family`
- `source`
- descriptors
- `status`
- load Promise

FontFaceSet 维护：

- FontFace 集合
- `ready` Promise
- `status`
- `load/check/add/delete/has`

字体加载状态会影响 `measureText`、computed font 和 layout 宽高。

## CSS.supports / matchMedia

- `CSS.supports` 返回值应来自当前 CSS 能力表。
- `matchMedia` 的结果来自 viewport、screen、orientation 和 media feature 状态。
- 不要让 CSS.supports 永远 true。

## Observer 关联

- ResizeObserver entry 的 `contentRect` 来自 layout 状态。
- IntersectionObserver entry 的 rect 和 ratio 来自元素位置、viewport 和 root 状态。
- 字体加载或样式变化后，如果目标读取布局，应能反映变化。

## 空壳风险

- `getComputedStyle` 返回元素 `style` 同一个对象。
- DOMRect 字段互相矛盾。
- `document.fonts.ready` 不是 Promise。
- 字体状态和 canvas `measureText` 无关。
- CSSStyleDeclaration 没有 length、索引和 `getPropertyValue`。
