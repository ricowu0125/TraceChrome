# TraceChrome trace 到验证码 artifacts 提取层

本文用于把已有 TraceChrome `trace_root`（或 MCP session）原始证据整理成可回放、可诊断的验证码 artifacts。不要另建一套重复样本库；TraceChrome trace 仍是原始真值，artifacts 只是索引、裁剪和可回放视图。

## 原则

- 不复制整份 trace，不把摘要当真值；每个 artifact 必须带 `source_refs` 指回 TraceChrome trace 原始路径、行号、请求 id 或 json_path。
- 只提取同一轮验证码的题面、图片、提交包和响应包；跨轮材料只能作为诊断对照。
- artifacts 可以喂给视觉 API、离线 solver 或回放 harness，但成功口径仍以在线提交响应或最终业务放行为准。
- 如果图片无法从 trace 中稳定还原，记录 `unresolved_images`，不要假造图片或用旧图替代。

## 提取顺序

1. 先通过 TraceChrome MCP `get_http_flows(session_id, url_pattern=...)`（或读取 `trace_root/http_packet/index.jsonl`）搜索验证码候选请求，并用 `get_request_detail` 获取完整请求/响应头与解压后响应体。
2. 按 `challenge_id/session_id/st/nonce/tp/type/captchaType`、Cookie、Referer、`origin_pid`、`origin_call_id` 和时间邻近关系分组。
3. 标出同轮的初始化请求、题面请求、图片请求、提交请求、提交响应和后续业务请求。
4. 通过 `get_call_tree` / `get_records(kind="jscall")` 复核请求发起点、JS 来源、提交 body 构造位置和 proof 字段来源。
5. 从 `cookie/`、`storage/`、`event/` 与 `jscall/` 补会话状态、DOM 布局、事件形态和坐标系证据。
6. 写出 `artifacts/`，同时在每个 JSON 中保留 `source_refs`。

## 图片提取

按证据强度处理图片：

```text
HTTP image body:
  响应体包含 image/png、image/jpeg、image/webp 等二进制或 base64，可直接写入 images/。

JSON base64 / data URL:
  题面响应包含 base64、data:image、background 字段，解码后写入 images/，保留原字段 json_path。

普通 URL:
  只保存 URL、headers、cookie 和 source_ref。只有能证明同轮 header/cookie/时效仍有效时，才允许在 test.py 中 live refetch。

blob / canvas / CSS 合成:
  先查 domtrace、jscall、eval、profile cache 是否有可还原数据。没有原始像素时记录 unresolved_images，不得用截图猜图。

profile cache:
  只定向读取命中的缓存条目，不全量扫描 profile；写入 cache path 和 cache key。
```

## 输出要求

`challenge_state.json` 至少补充：

```json
{
  "provider": "unknown",
  "challenge_type": "unknown",
  "challenge_id": "",
  "session_id": "",
  "same_round": true,
  "image_fields": {},
  "unresolved_images": [],
  "source_refs": [
    {
      "kind": "http_packet",
      "path": "http_packet/index.jsonl",
      "line": 0,
      "request_id": "",
      "json_path": ""
    }
  ]
}
```

`submit_request.json` 和 `submit_response.json` 必须能回指提交接口原始包。`proof_debug.json` 只能记录已解析出的 proof 结构、长度、字段名和来源，不要把未知密文字段强行解释成轨迹。

## 失败边界

- trace 中能看到图片请求，不代表已经有可给视觉 API 的图片文件。
- 只有 URL 没有同轮 cookie/header/缓存时，不算已提取图片。
- 题面、图片、answer、proof、submit 不能跨轮拼接。
- artifacts 只是便于复盘和回归测试；不得替代当前在线验证。
