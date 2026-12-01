# 验证码失败归因树

验证码失败必须分层归因。不要把所有失败都归到补环境，也不要把验证码失败误判成签名失败。

## L0 没有进入验证码链

现象：

```text
无初始化请求
无题面请求
业务接口直接失败
页面分支没有创建验证码组件
```

优先查：

```text
触发点
账号/业务参数
cookie/storage 初始态
页面脚本版本
入口函数调用
资源加载
```

## L1 初始化失败

现象：

```text
session/config/fp 接口失败
缺少 challenge id/session id/jwt/config
初始化响应 code 非 0
```

优先查：

```text
请求 URL/method/header/body
Referer/Origin
cookie jar
UA/client/version
前置签名或指纹
```

## L2 拿不到题面

现象：

```text
初始化成功但无 img/question
题面接口 code 非 0
tp/type 不符合预期
```

优先查：

```text
同轮 st/fp/session
题面请求 proof
refresh/check 阶段混淆
资源版本
服务端状态推进
```

## L3 图片答案错误

现象：

```text
题面正常，提交失败
人工看 offset/points/angle 明显不对
视觉低置信度或坐标偏移
```

优先查：

```text
图片 natural/rendered 坐标
devicePixelRatio / CSS zoom
旋转角方向
宫格 index base
点击顺序
OCR 文本
```

## L3.5 题型已切换

症状:

```text
同一产品上一轮是滑块，下一轮响应出现点选、宫格、旋转、文字、行为或人工校验字段
原 solver 仍输出 offset/track，但提交接口要求坐标集合、格子索引、点击顺序或新 proof schema
连续失败后响应码或配置字段变化，图片 URL、prompt、tp/type/captchaType 与上一轮不一致
```

优先查:

```text
当前轮 challenge_type 是否已重判
previous_type / variant_reason / risk_signal 是否记录
题面、DOM、事件、提交包、失败包是否来自同一轮
solver、事件策略、proof schema、成功口径是否仍沿用上一轮
```

处理原则：先补新题型证据，不要强行修上一轮滑块轨迹。

## L4 行为 proof 错误

现象：

```text
答案看似正确但提交失败
失败码指向 verify fail / invalid track / risk reject
proof 长度级别异常
```

优先查：

```text
事件类型顺序
target 命中
轨迹点数量
总耗时
端点误差
DOM layout
proof 字段完整性
是否由目标 JS 生成
```

## L5 同轮状态错误

现象：

```text
同样 answer/proof 有时成功有时失败
旧样本重放失败
token 已消费
```

优先查：

```text
session id
challenge id / st / nonce
cookie jar
storage
题面和答案是否同轮
bridge vs split runtime
token 时效
```

## L6 token 已拿到但业务不放行

现象：

```text
验证码接口返回 token
原业务仍提示验证码错误或风控失败
```

优先查：

```text
token 注入字段
token 是否进入加密前明文
签名/加密是否覆盖 token
业务 cookie 是否同会话
token 是否过期或被消费
是否还需要 h5st/black_box/其它风控参数
```

## L7 传输或客户端指纹差异

现象：

```text
浏览器成功，本地 HTTP 客户端失败
HTTP 403 / 空 body / TLS reset
相同 body 不同客户端结果不同
```

优先查：

```text
HTTP/2
TLS/JA3
Header 顺序
压缩协商
代理
Cookie domain/path
请求库序列化
```

## 处理规则

- 每次失败只归一个主层级，可以附次要疑点。
- 归因必须写证据：响应、边界差异、artifact、trace 行、请求字段。
- 未验证的猜测写入“待验证”，不得写成结论。
- 已证伪路线必须写入进展清单，避免重复排查。
