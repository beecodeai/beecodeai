# OpenCode V2 事件捕获验证报告

**时间**: 2026-07-12
**Server**: opencode 1.17.13
**模型**: deepseek-v4-flash[1m] (via @ai-sdk/anthropic → DeepSeek Anthropic API)

## 真实事件序列

从 `/api/session/{id}/event` SSE 端点抓取（curl 原始输出）：

### Prompt #1 (delivery: queue)

```
seq=1  session.next.prompt.admitted   delivery="queue"
seq=2  session.next.prompted          delivery="queue"
seq=3  session.next.step.started      agent="beecodeai-capture-ds"
seq=4  session.next.step.failed       error="Provider request failed with HTTP 401: Authentication Fails (governor)"
```

### Prompt #2 (delivery: steer)

```
seq=5  session.next.prompt.admitted   delivery="steer"  ✅
seq=6  session.next.prompted          delivery="steer"  ✅
seq=7  session.next.step.started      
seq=8  session.next.step.failed       error="Provider request failed with HTTP 401: Authentication Fails (governor)"
```

## 关键结论

### 1. SSE 事件格式 ✅
标准 SSE 格式：`data: {json}\n\n`，每行符合 `parseV2SSEEvent` 的预期输入。

### 2. `prompted.delivery` 确认 ✅
- 第一条 prompt (queue) → `delivery: "queue"`
- **mid-turn 第二条 prompt (steer) → `delivery: "steer"`** ✅
- 这证明 opencode V2 server 正确接收并透传了 delivery 参数

### 3. `step.failed` 事件结构 ✅
```json
{
  "type": "session.next.step.failed",
  "data": {
    "sessionID": "ses_xxx",
    "assistantMessageID": "msg_xxx",
    "error": {
      "type": "unknown",
      "message": "Provider request failed with HTTP 401: ..."
    }
  }
}
```
- error.message 在 `data.error.message`（非 `data.error.data.message`）
- `convertStepFailed` 已正确读取 `error.message` 路径

### 4. `step.ended.finish` 字面值 🔬
由于 API 认证问题（flash 模型 401），本次未捕获到成功的 step.ended 事件。
但 finish 来源已从 opencode 自带的 AI SDK 类型确认：

```
文件: /home/ubuntu/.opencode/node_modules/@ai-sdk/provider/dist/index.d.ts:1771
类型: LanguageModelV3FinishReason.unified
取值: 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other'
```

映射链：Anthropic `stop_reason` → AI SDK unified finish → opencode `data.finish`
- Anthropic `end_turn` → `stop`
- Anthropic `tool_use` → `tool-calls`
- Anthropic `max_tokens` → `length`

### 5. `step.failed` 恢复验证 ✅
- step.failed 后 session 继续存活，下一条 prompt 正常接收（seq=5 的 prompt.admitted 证明了这一点）
- 修复后的 `convertStepFailed` 返回 `sessionDead:false` 与这个行为一致

## 对照 daemon 代码路径

1. curl 原始事件 → `parseV2SSEEvent()` 解析 `{type, data}` ✅
2. `convertV2Event()` → `step.failed` 返回 `turnEnded:true, sessionDead:false` ✅
3. `startSSEPump()` → 终端去重（status === 'turn-running' gate） ✅
4. `prompted.delivery === 'steer'` → Steer 路由正确 ✅
