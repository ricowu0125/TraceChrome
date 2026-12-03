# 工作流程：阶段 0-3（续跑盘点、TraceChrome 采证与请求链基线）

---

## 续跑恢复门禁

进入阶段 0 前，先判断本轮是否为同一任务续跑：
1. 若任务目录存在 `补环境进展清单.md`，先读取其中的“当前阶段快照”“目标矩阵”“已读证据/引用”“阶段 3 确认状态”“阶段 4 门禁”和“下一步阻塞点”。
2. 若用户最新消息未改变目标、trace、请求链、账号/页面状态或验证口径，沿用清单已确认结论，**不得重复全量盘点或重读 `目标.txt`**。
3. 若清单记录 `stage3_user_confirmed=true` 且阶段 4 门禁仍满足，用户仅是确认/追问时，直接推进清单中的下一步。
4. 若用户补充了新的 `target_info.md` / `param_info.md` / 新 TraceChrome 会话，仅做增量审计；发生冲突时记录 `resume_decision=rollback` 及原因。

---

## 阶段 0：输入检查与目标判定

1. 盘点任务目录现状：`code.js`、`runtime/*.code.js`、`test.py`、`补环境进展清单.md`、可选目标说明文件（`target_info.md` / `param_info.md` / `目标.txt`）以及已有的离线 trace 目录或活跃的 TraceChrome MCP 会话（调用 `list_sessions()` 检查）。
2. 目标说明文件仅作线索；与 TraceChrome 实测请求链或 `jscall` 证据冲突时，以真实浏览器证据为准并记录冲突。
3. 判定任务目标类型：
   - `signature`：只恢复签名、加密或指纹参数（如 `h5st`、`a_bogus`、`sensor_data`、`black_box`）
   - `captcha`：验证码/挑战通过并获取凭证（并标记 `captcha_login` 或 `captcha_business`）
   - `hybrid`：验证码凭证 + 签名/加密参数混合链
   - `full_flow`：完整业务链路，必须进一步标记子类型：
     - `full_flow_captcha_chain`（含验证码/挑战链）
     - `full_flow_stateful_business`（登录态状态型业务动作，依赖账号态、业务对象 ID、动态安全 token）
     - `full_flow_protocol_business`（WebSocket/WSS/protobuf/心跳/ACK/回执长连接协议）
     - `full_flow_guarded_send`（发送/评论/发布/下单等主动动作，必须以服务端回执或实际生效为口径）
   - `unknown`：证据不足，需先通过 TraceChrome MCP 采集基线。
4. **架构盲区快速预判（可选）**：默认以当前 TraceChrome 实采因果链为唯一真值；若目标属于多段挑战、跨域 iframe、两段式 Cookie 注入、交互校验或 WebSocket 协议，可按需速览 `references/runtime-architecture-patterns.md` 避开常见架构陷阱（严禁套用任何历史字段值）。

---

## 阶段 1：本地现状盘点

- 若 `test.py`、`code.js` 或 `runtime/*.code.js` 已存在且非空，记录现有入口、请求配置与可运行时的原始报错现象（本阶段不做定性猜测）。
- 若文件尚不存在或为空，只记录为空，不因此阻塞进入阶段 2 采证。

---

## 阶段 2：TraceChrome MCP 采集与请求链基线定位

### 2.1 何时通过 TraceChrome MCP 采集 / 补采
- **无匹配 trace 或现有会话版本/账号过期**：直接调用 TraceChrome MCP 启动有头全量基线采集：
  ```json
  browser_start({
    "url": "<目标 URL>",
    "trace_profile": "full",
    "headless": false
  })
  ```
- **需要交互动作触发**（如点击登录、翻页、触发验证码）：可在 `browser_navigate` / `eval_js` 触发动作或由用户在可见窗口完成交互，配合 `wait_for(condition={"total_flow_count": ..., "trace_idle_ms": 2000})` 等待落盘，完成后调用 `browser_stop()` 确保内核 `atexit` 冲刷全部日志。
- **需要主动触发降级/交互分支采证**（如真实浏览器自动 `complete` 而本地 Node 进入 `interactiveBegin`）：先 `browser_start(trace_profile="full", headless=false)`（不传 `url` 停留在 `about:blank`），再通过 `browser_navigate(url=..., preload_script="...")` 在页面脚本执行前注入受控宿主降级脚本触发交互分支，随后用 `get_decision_probe` 与 `get_call_detail(direction="ancestors")` 定位真实决策分支。
- **高频 VM 函数需加深采样**：仅在已有 `call_aggregate` 证明需要看第 321 次以后明细时，定向在 `extra_env` 中调高 `MOZ_DOM_JSCALL_FUNC_DETAIL_LIMIT`（如 `"5000"` 或 `"0"`）补采，不做无目的重采。

### 2.2 还原请求链与定位生成位置
1. 调用 `get_summary(log="all")` 确认各进程 PID、`realms`（`window`/`iframe`/`worker`）、`worker_instances`（含 `terminated_before_init` 等生命周期状态）、`http_packet` 汇总与日志完整性（`invalid_lines === 0`）。
2. 调用 `get_http_flows(filters=...)`（注意区分执行 Realm `realm_kind` 与 `creator_realm_kind`）与 `get_request_detail(request_key=..., body="text"|"save")` 梳理：
   - 前置预热请求、挑战/题面请求、目标业务请求；
   - 完整请求面（URL、Method、Query、Header、Cookie、Body、Content-Type、Set-Cookie、响应自动解压文本 `decompressedText`）；
   - 目标请求的发起进程 `origin_pid` 与 `origin_call_id`。
3. 先用 `list_scripts()` 与 `get_api_footprint(include_workers_of=...)` 摸清脚本 `1→N` 实例归属与目标 Realm（含其名下 Worker）的宿主 API 调用面，再调用 `get_call_detail(pid=origin_pid, call_id=origin_call_id, direction="both", source_context_lines=10)` 与 `get_call_tree(pid=origin_pid, root_call_id=origin_call_id)` 追溯参数/加密体/token 生成函数、祖先决策栈、脚本来源（`get_script_source` 支持 `byte_range`/`around_col`）与异步链。
4. 如涉及跨 Realm 消息、异常探测或 Cookie/Storage/Event/Wasm/Entropy 依赖，优先使用 `get_messages()`、`get_exceptions(dedupe=true)`、`get_records(log="cookie"|"storage", mode="timeline")`、`get_records(log=..., filters={"pid": origin_pid}, mode="raw")` 与 `get_wasm()` 核对读写时序。

---

## 阶段 3：VMP/版本风险盘点与进入补环境门禁

### 3.1 记录运行时形态与版本风险
```text
runtime_shape:   normal_js | suspected_vmp | confirmed_vmp | wasm_runtime | worker_runtime | unknown
version_risk:    unknown | candidate | multi_trace_confirmed_stable | multi_trace_confirmed_divergent
version_material: target_js_url/sha256, eval_sha256, worker_url, wasm_sha256, server_blob_hash, cookie/storage seed
```
- 凡目标链路经过 VMP、动态 `eval`、Server 下发不透明 blob、Worker 或 Wasm，`version_risk` 至少标记为 `candidate`；单 trace 下不得宣称已排除多版本风险。

### 3.2 阶段 0-3 必须输出的结构化摘要（同步写入 `补环境进展清单.md`）
```text
- 目标类型 / full_flow 子类型:
- 识别到的运行时架构形态（参考 `references/runtime-architecture-patterns.md`，无则写通用）:
- TraceChrome 会话 ID 与 trace_root:
- runtime_shape / version_risk / version_material:
- 目标参数 / token / 凭证及注入位置:
- 完整请求链（前置请求 → 题面/挑战请求 → 目标/校验请求 → 业务放行验证请求）:
- 目标 JS 来源（URL + 落盘文件名）与生成方式（函数直出 / 请求边界 / Cookie 预生成 / 动态 eval）:
- 最小入参、成功口径、失败口径:
- 是否与用户声明存在冲突:
```

### 阶段 4 进入门禁
必须同时明确：① 目标 JS 与固定可验证版本、② 完整入参、③ 生成方法、④ 请求链与 `code.js`/`test.py` 分工、⑤ TraceChrome 调用与 DOM 真值证据，方可进入阶段 4 修改 `code.js`。
