# 验证码 artifact schema

验证码任务必须沉淀可回放、可诊断的最小样本。不要只把结论写在聊天或进展清单里。

## 推荐目录

```text
artifacts/
  challenge_state.json
  session_state.json
  images/
    b1.png
    b2.png
    sheet.png
  answer.json
  proof_debug.json
  submit_request.json
  submit_response.json
  business_request.json
  business_response.json
```

字段中不得保存明文密码、完整账号敏感信息或未脱敏 key。验证码 token 可以保存长度和 hash，必要时保存当前调试值但必须标记时效。

如果 artifacts 来自 TraceChrome trace，不要复制整份 trace；只保存同轮可回放材料和 `source_refs`。提取细则见 `references/trace-captcha-artifact-extraction.md`。

## challenge_state.json

```json
{
  "challenge_type": "slider_puzzle",
  "provider": "unknown",
  "challenge_id": "",
  "session_id": "",
  "st": "",
  "nonce": "",
  "previous_type": "",
  "variant_reason": "",
  "risk_signal": {"failure_count": 0, "response_code": "", "server_state": ""},
  "tp": "",
  "image_fields": {"b1": "images/b1.png", "b2": "images/b2.png"},
  "unresolved_images": [],
  "source_refs": [],
  "issued_at": 0,
  "source": "online",
  "same_round": true
}
```

## session_state.json

```json
{
  "cookie_domains": [],
  "storage_keys": [],
  "headers_relevant": [],
  "token_fields": [],
  "fresh": true,
  "notes": ""
}
```

## answer.json

```json
{
  "type": "rotate_slider",
  "offset": 110,
  "angle": 181.0,
  "angle_semantics": "clockwise_correction",
  "points": [],
  "grid_indices": [],
  "coordinate_space": "track_px",
  "confidence": 0.86,
  "source": "vision_api",
  "needs_human_check": false,
  "missing_info": [],
  "reason": ""
}
```

## proof_debug.json

```json
{
  "proof_type": "slider",
  "proof_keys": ["ht", "wt", "bw", "sw", "list", "ii"],
  "track_width": 290,
  "slider_width": 48,
  "point_count": 101,
  "duration_ms": 1600,
  "distance_px": 142,
  "avg_speed": 0.0,
  "max_speed": 0.0,
  "jitter_px": 0.0,
  "overshoot_px": 0.0,
  "backtrack_count": 0,
  "body_lengths": {"tk": 0, "ct": 0, "cs": 0},
  "generated_by_target_js": true
}
```

## submit_response.json

```json
{
  "url": "",
  "http_status": 200,
  "code": 0,
  "s_code": null,
  "msg": "",
  "token_field": "vt",
  "token_len": 192,
  "success": true,
  "raw_excerpt": ""
}
```

## business_response.json

```json
{
  "url": "",
  "http_status": 200,
  "captcha_blocked": false,
  "entered_business": true,
  "business_code": "",
  "next_security_step": "",
  "notes": ""
}
```

## 进展清单引用

进展清单不贴大 JSON，只记录路径和结论：

```text
题面: artifacts/challenge_state.json
答案: artifacts/answer.json
proof: artifacts/proof_debug.json
提交响应: artifacts/submit_response.json
业务响应: artifacts/business_response.json
```

如果没有保存 artifact，必须说明原因。
