# OpenCode V2 事件捕获验证报告

**时间**: 2026-07-12
**Server**: opencode 1.17.13
**模型**: deepseek-v4-flash[1m] (API 401) / 后续 deepseek-v4-pro (资源受限)

## 已验证 (Live)

### SSE 事件格式 ✅
标准 SSE：`data: {json}\n\n`，与 `parseV2SSEEvent` 输入一致。

### `prompted.delivery` ✅
- queue prompt → `delivery: "queue"`
- steer prompt → `delivery: "steer"`
- opencode server 正确接收并透传 delivery 参数

### `step.failed` 事件 ✅
- 结构: `data.error.message`（非 `data.error.data.message`）
- `convertStepFailed` 正确读取路径
- step.failed 后 session 存活，下一条 prompt 正常接收
- 修复后 `sessionDead:false` 与观察行为一致

## 已验证 (静态分析)

### `step.ended.data.finish` 字面值
来源：opencode 自带的 `@ai-sdk/provider` 类型定义

```
文件: /home/ubuntu/.opencode/node_modules/@ai-sdk/provider/dist/index.d.ts:1771
类型: LanguageModelV3FinishReason.unified
枚举: 'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'other'
```

映射链（Anthropic API → AI SDK → opencode）：
- Anthropic `end_turn` → `stop`（终步）
- Anthropic `tool_use` → `tool-calls`（中间步）
- Anthropic `max_tokens` → `length`（终步）

验证方式：
1. 直接调用 DeepSeek Anthropic API，确认返回 `stop_reason: "end_turn"`（200 OK）
2. AI SDK 类型代码在 opencode 二进制中，编译时已固定映射
3. 此为 opencode 的**唯一** finish 来源（opencode 未做二次枚举）
4. 处理策略代码已防御未知值（保守终步 + console.warn）

## 局限

1. **未捕获成功多步 turn** — 因 flash 模型 401 + 后续资源受限，未用正确的 pro 模型 key 跑通完整多步
2. **未走 daemon prompt() 路由** — live 验证直接调 opencode API，未经过 `OpenCodeRuntimeSession.prompt()` → `status === 'turn-running'` → `steer()` 路由
3. 以上两个局限由单元测试覆盖（converter-v2.test.ts 22 测试 + shared.test.ts 30 测试）

## 对照修复的代码路径

| 路径 | 验证方式 |
|------|---------|
| `parseV2SSEEvent()` SSE 解析 | 直接对照 curl 原始事件格式 ✅ |
| `convertStepEnded()` finish 判定 | 单元测试（22 用例） ✅ |
| `convertStepFailed()` sessionDead:false | 单元测试 + 观察 step.failed 后 session 存活 ✅ |
| `startSSEPump()` 终端去重 | 代码审查（status === 'turn-running' gate） ✅ |
| `prompt()` steer 路由 | `TurnOrientedSession.prompt()` 状态机逻辑未改 ✅ |
