# 通用验证码链路 workflow

本文用于所有验证码 / challenge / yzm / risk proof 任务。目标是把验证码拆成稳定层级，避免把图片识别、轨迹 proof、会话状态、签名和业务放行混在一起判断。

## 核心原则

- 成功口径必须来自当前在线响应或最终业务放行，不来自 trace 历史样本、fixture、本地能跑或字段长度相近。
- 图片答案只解决 `answer`，不替代 token、session、Cookie、proof、签名、请求体或最终业务验证。
- `code.js` / `runtime/*.code.js` 只产请求侧产物：初始化请求、题面请求、proof、签名、加密 body 或请求片段。
- `test.py` 负责响应侧和会话侧：真实请求、Cookie/storage 合并、题面保存、答案识别、提交校验、token 注入和最终业务验证。
- 任何验证码 token 都默认绑定同轮 session、题面、Cookie、服务端状态和时间窗口；旧 token 只能作对照。

## 验证码生命周期

每个验证码任务都按以下状态机记录：

```text
业务触发点
→ 初始化 / session / config
→ 题面请求
→ 题面图片 / 题目文本 / 行为要求
→ 答案求解
→ 行为 proof / 签名 / 加密体生成
→ 提交校验
→ 通过凭证
→ 凭证注入原业务
→ 最终业务放行 / 业务错误 / 二次验证
```

缺少任一节点时，不得宣称全流程完成。

## 题型分类

先按证据给 `challenge_type` 定类：

```text
slider_puzzle      拼图滑块，常见背景图 + 小块图
rotate_slider      旋转滑块，拖动距离映射旋转角
track_only         无明显图片答案，主要校验行为轨迹
click              单点点击
text_click         文字点选
order_click        顺序点选
grid_select        九宫格 / 多宫格选择
icon_match         图标匹配
object_click       目标物点击
ocr_text           图片文字输入
audio              音频验证码
invisible          隐形 challenge / 风控静默验证
behavior_only      纯行为验证
sms_email_manual   外部短信、邮箱、人工验证边界
hybrid             验证码 token + 签名 / 加密 / 指纹混合链
unknown            证据不足，必须补题面和请求链
```

`unknown` 时先补证据，不要直接猜题型或写固定 solver。

## 动态题型与风控升级

验证码产品是风控编排器，不是固定题型。`provider` 和 `challenge_type` 必须分开记录:

- `provider`: 安全产品或验证码产品，例如 JCAP、Geetest、CaptchaX、内部风控组件。
- `challenge_type`: 当前轮真实题型，例如 `slider_puzzle`、`click_select`、`grid_select`、`behavior_only`。

同一产品在不同账号态、IP、设备指纹、失败次数、业务动作、时间窗口下可能切换:

`invisible -> slider_puzzle -> rotate_slider -> click_select/order_click -> grid_select -> behavior_only -> sms_email_manual`

硬规则:

- 每一轮题面响应后都重新判定 `challenge_type`，不得沿用上一轮题型。
- `references/runtime-architecture-patterns.md` 只提供通用架构要点，不能替代本轮 TraceChrome 实采与题型识别。
- 连续失败后重新拉题面时必须重新读取 `tp/type/captchaType/question/img/prompt/config`。
- 题型切换是风控信号，不是异常；不要把点选/宫格新题型误判为滑块 offset 或轨迹错误。
- 题型变化后必须重新选择 solver、事件策略、proof schema、artifact schema 和验证口径。
- 进展清单要记录最近题型序列，不要只写“某产品滑块”。

建议在 `challenge_state.json` 记录:

```json
{
  "provider": "unknown",
  "previous_type": "",
  "challenge_type": "unknown",
  "variant_reason": "",
  "risk_signal": {
    "failure_count": 0,
    "response_code": "",
    "server_state": ""
  }
}
```

## 最小证据集

进入补环境前至少确认：

```text
触发点:
初始化接口:
题面接口:
提交接口:
通过凭证字段:
原业务凭证注入位置:
目标 JS / chunk / worker:
当前题型:
成功响应样本:
失败响应样本:
```

验证码图片、答案和提交 proof 必须来自同一轮题面。跨轮混用只能用于诊断。

## 请求链职责

`code.js` 应保留稳定入口或稳定 runner：

```text
build_captcha_init(input)
build_captcha_challenge(input)
build_captcha_answer(input)
get_captcha_proof(input)
```

`test.py` 应维护：

```text
requests.Session / curl client
cookie jar
storage seed
challenge state
artifacts 保存
vision / rule solver 调用
真实提交
最终业务验证
```

如果必须使用 bridge，优先让初始化、题面、拖动/点击、答题 proof 在同一个 JS runtime 内完成。

## 标准推进顺序

```text
1. 用 TraceChrome MCP `get_http_flows` / `http_packet` 定位初始化、题面、提交、业务放行接口。
2. 用 jscall 定位目标 JS 入口、请求发起点、proof 生成外层调用和入参。
3. 保存同轮题面、请求、响应、Cookie/storage。
4. 判定题型并写入进展清单。
5. 只让图片 solver 产生 answer。
6. 由目标 JS 在补齐环境后生成 proof / body。
7. 真实提交校验接口。
8. 如果返回 token，立即同会话注入原业务请求。
9. 失败时按 `captcha-failure-taxonomy.md` 分层归因。
10. 成功或失败都更新 artifact 和进展清单。
```

## 成功判定

按目标口径二选一：

```text
验证码口径:
提交接口返回 code=0 / success=true 且 token/vt/ticket/validate 非空。

业务口径:
原业务接口完成人机校验流程后，进入真实业务响应。
```

如果验证码 token 已拿到但原业务不放行，不要回头盲补图片或轨迹；优先检查 token 注入、签名、加密、Cookie、时效和同轮状态。

## 记录要求

每轮至少记录：

```text
challenge_type
challenge_id / st / nonce / session id
图片或题面路径
answer 来源和置信度
proof 字段名和长度级别
提交接口响应 code/msg/token_len
是否注入原业务
失败层级或成功口径
```
