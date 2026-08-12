# Wire Protocol v4.2 — Session-scoped 长生命周期 Query

beecodeai-daemon-v4 ↔ 客户端（SDK / app）传输协议的 v4.2 升级。

- **版本**：v4.2
- **日期**：2026-05-22
- **变更性质**：破坏性升级，不留兼容窗口

v4.2 仅改动 WS 流协议与客户端 SDK 消费模型；`daemon` / `agent` / `project` / `session` /
`subagent` 模块的 HTTP RPC 与 v4.1 完全一致。

---

## 1. 动机

v4.1 把 Query 升级为长生命周期会话容器，但 WS 协议沿用了 turn-scoped 的几个遗留设计：

- **`End` 事件语义过载**：正常 turn 终态、SDK crash、SessionNotFound、BufferTruncated 都复用同一种
  事件，客户端 SDK 不得不为 4 种语义写 4 段分支判断，最终把 `receiveEvents` 写成 turn-scoped
  （`End → return`），与协议承诺的 "session-scoped 长会话" 模型不符。
- **`BufferTruncated` 既是错误又是事件**：subscribe 时若 `lastSeq` 落入丢弃区间，daemon 合成
  一帧 `End { errorMessage:'BufferTruncated' }` 并断开。错误结构混入正常事件流，客户端难辨。
- **WS 控制帧不是 RPC**：subscribe / unsubscribe 没有 requestId，应答与请求靠时序约定匹配，
  并发场景容易错位。SessionNotFound 又走合成事件 `End` 而非控制帧错误，进一步污染事件流。
- **dead session 留 tombstone**：CLI 子进程崩溃后 session 标记 dead 但保留 entry，晚到的
  subscribe 拿到的不是 "session 不存在"，而是 "session 存在但 dead" 的奇怪状态。

v4.2 据此把 4 个遗留设计一次性切除。

---

## 2. 核心状态机（与 v4.1 一致，但语义清晰）

```
nonexistent ──query/open──► idle
                              │ query/sendPrompt
                              ▼
                            turn-running
                              ├── SDK result 到达 ─────────────► idle
                              ├── query/interrupt ─► SDK result(error_during_execution) ─► idle
                              └── SDK crash / transport 异常 ─► dead (立即清)

idle/turn-running ── IDLE_TIMEOUT 无活动 ──► closing ──► gone (写 SessionTerminated{closed})
idle/turn-running ── query/close ──────────► closing ──► gone (写 SessionTerminated{closed})
```

- 一个 `sessionId` ↔ 一个长生命周期 Query ↔ 一个 SDK 子进程。
- **turn 边界由 SDK `result` 消息识别**（`type:'result'`，subtype 标识 success/interrupted/error）。
  daemon 不再为 turn 终态写任何 buffer 事件——SDK `result` 自身已经是 turn 终态。
- **session 终态由专门的 `SessionTerminated` 事件标识**，session 一辈子最多一帧（`dead` 或 `closed`）。
- **dead session 立即清**：广播 `SessionTerminated{dead}` 后 `entries.delete + buffers.remove`，
  不留 tombstone。晚到的 subscribe 拿到 `SessionNotFound`。
- **close session 写终态**：`registry.close()` 在销毁前先 buffer 广播 `SessionTerminated{closed}`，
  让现有订阅者识别"主动关闭"。

---

## 3. query 模块方法表（与 v4.1 一致）

| 方法 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `query/open` | `{ sessionId?, options?, callbacks? }` | `{ sessionId }` | 创建/恢复长生命周期 Query |
| `query/sendPrompt` | `{ sessionId, prompt }` | `{ accepted: true }` | 推 prompt 触发一轮 turn |
| `query/close` | `{ sessionId }` | `{ closed: true }` | 显式销毁 Query |
| `query/listActive` | `{}` | `Array<{ sessionId, status, lastTurnAt? }>` | 列出所有活的 Query |
| `query/interrupt` | `{ sessionId }` | `{ interrupted: true }` | 打断当前 turn |
| `query/callbackResponse` | `{ callbackId, result }` | — | 回传 callback 结果 |
| `query/get*` / `query/set*` 等 | `{ sessionId, ... }` | 各自 | control 读/写方法 |

v4.1 → v4.2 没有 HTTP RPC 方法层面的变更。

---

## 4. WebSocket 协议（v4.2，RPC 化）

### 4.1 帧形态总览

#### 入站帧（client → daemon）

| 帧类型 | 形状 | 说明 |
|---|---|---|
| `subscribe` | `{ type, requestId, sessionId, lastSeq? }` | 订阅 session 事件流，**requestId 必填** |
| `unsubscribe` | `{ type, requestId, sessionId }` | 取消订阅，**requestId 必填** |
| `ping` | `{ type:'ping' }` | 心跳，不需要 requestId |

非法 JSON 帧 / schema 校验失败的帧 → **静默丢弃**，不返回错误（不污染 RPC 通道）。

#### 出站帧（daemon → client）

| 帧类型 | 形状 |
|---|---|
| `subscribe-response`（成功） | `{ type, requestId, ok:true, result:{ firstAvailableSeq, status } }` |
| `subscribe-response`（错误） | `{ type, requestId, ok:false, error:{ code, message } }` |
| `unsubscribe-response`（成功） | `{ type, requestId, ok:true }` |
| `unsubscribe-response`（错误） | `{ type, requestId, ok:false, error:{ code, message } }` |
| `event`（事件信封） | `{ type:'event', event: StreamEvent }` |
| `pong` | `{ type:'pong' }` |

### 4.2 subscribe RPC 应答

成功：

```jsonc
{
  "type": "subscribe-response",
  "requestId": "uuid-of-request",
  "ok": true,
  "result": {
    "firstAvailableSeq": 0,        // buffer 中当前最早可重放的 seq
    "status": "idle"               // 'idle' | 'turn-running' | 'closing'
  }
}
```

- `firstAvailableSeq`：调用方据此判断是否有 gap。若 `lastSeq + 1 < firstAvailableSeq` 即发生
  buffer 截断（gap）；daemon 仍正常订阅成功，由客户端业务层决定如何处理 gap（参考 §6）。
- `status`：当前 session 态。UI 状态机可据此立即初始化，无需等下一个事件。

错误：

```jsonc
{
  "type": "subscribe-response",
  "requestId": "uuid-of-request",
  "ok": false,
  "error": { "code": "SessionNotFound", "message": "session 'xyz' not found" }
}
```

- v4.2：SessionNotFound 走 `subscribe-response.error`，**不再合成 `End` 事件**。

### 4.3 StreamEvent 自包含

```ts
type StreamEvent = {
  sessionId: string
  seq: number
  type: 'SDKMessage' | 'SDKCallback' | 'SDKCallbackResolve' | 'SessionTerminated'
  data: ...
}
```

- 所有事件都在 event 对象内部携带 `sessionId + seq`。**信封顶层不再携带 sessionId/seq**（这两
  个字段曾在 v4 短暂出现在信封外层）。
- `seq` 按 `sessionId` 单调递增，跨 turn 累计。
- 信封：`{ type:'event', event: <StreamEvent> }`。

### 4.4 turn 边界识别

daemon 忠实转发 SDK 原始消息序列。**turn 边界由 SDK `result` 消息标识**：

```jsonc
// SDKMessage 事件，data 为原始 SDK result message
{
  "type": "SDKMessage",
  "sessionId": "...",
  "seq": 42,
  "data": {
    "type": "result",
    "subtype": "success" | "error_during_execution" | "error_max_turns" | ...
    ...
  }
}
```

- 客户端从 `event.data.type === 'result'` 判定 turn 结束。
- daemon 不为 turn 终态写任何 buffer 事件——v4.1 的 `End { isComplete:true }` 已删除。

### 4.5 SessionTerminated 事件

session 一辈子最多收到一帧 `SessionTerminated`，标识 session 终态：

```jsonc
{
  "type": "SessionTerminated",
  "sessionId": "...",
  "seq": 99,
  "data": {
    "reason": "dead" | "closed",
    "error": { "code": "...", "message": "..." }   // 仅 reason:'dead' 时可能附带
  }
}
```

- `reason: 'dead'`：SDK 子进程异常退出 / transport 错误。daemon 在写入此事件后**立即**
  `entries.delete + buffers.remove`，不留 tombstone。
- `reason: 'closed'`：`query/close` RPC 或 idle TTL 触发的主动关闭。daemon 在写入此事件后
  销毁 buffer。
- 写入此事件后 daemon 关闭 buffer，订阅者收完此帧后流自然结束。

### 4.6 重订阅与 buffer

- 单 `sessionId` 一个 buffer，与 session 同生命周期。
- 按 turn 边界（SDK `result` 到达）保留最近 `BEECODEAI_KEEP_RECENT_TURNS` 个 turn（默认 2），
  更早的整段丢弃。
- daemon 记录 `firstAvailableSeq`，通过 `subscribe-response.result.firstAvailableSeq` 暴露。
- **v4.1 的 `BufferTruncated` 错误码已删除**：gap 不再是错误，是事实。客户端业务层根据
  `firstAvailableSeq` 决定后续行为（参考 §6）。

### 4.7 多订阅者

- 一个 session 可被多个 WS 连接同时订阅。
- 所有订阅者收到完全一致的事件序列（按 seq 严格有序）。
- closer 自身的 `receiveEvents` **不会**收到 `SessionTerminated{closed}`：客户端 SDK 的
  `close()` 通过本地标志即时终止 generator（避免 `close()` 之后还要"等终态广播"）。
  终态广播仅供**其它订阅者**观察（重连 / 多端订阅）。

---

## 5. 错误码（v4.2）

### 5.1 通用错误码

`ParseError` / `InvalidRequest` / `InvalidParams` / `MethodNotFound` / `MethodNotAllowed` /
`PayloadTooLarge` / `InternalError` / `CallbackTimeout`、资源类
`AgentNotFound / ProjectNotFound / SessionNotFound / SessionCompleted / QueryNotFound /
CallbackNotFound / StreamNotFound`——与 v4.1 一致。

### 5.2 长生命周期 Query 专用错误码

| 错误码 | HTTP | 触发条件 |
|---|---|---|
| `TurnInProgress` | 409 | `sendPrompt` 时上一轮 turn 未结束 |
| `SessionDead` | 410 | RPC 路径下，给已 `dead` session 发 `sendPrompt`/`interrupt`/etc. |

### 5.3 已删除（v4.1 → v4.2）

- **`BufferTruncated`**：buffer 截断改为内部实现事实，通过 `subscribe-response.result.firstAvailableSeq`
  暴露，不再是错误。

### 5.4 `SessionDead` 语义收窄

v4.1：`SessionDead` 同时用于 HTTP RPC 与 WS 路径。
v4.2：`SessionDead` 仅用于 HTTP RPC 路径（如 `query/sendPrompt` 给已 dead session）。WS 路径
下，session dead 的语义由两条路径表达：

- **session 还活着但即将 dead** → 现有订阅者收到 `SessionTerminated{reason:'dead', error}` 事件。
- **session 已 dead 且 entry 已清** → 新的 `subscribe` 拿到 `subscribe-response.error{SessionNotFound}`。

---

## 6. 客户端 SDK 消费模型（session-scoped）

### 6.1 receiveEvents 生命周期

```ts
const q = client.query({ options })
await q.waitForInit()

// session-scoped consume loop：跨多个 turn 一直消费
for await (const event of q.receiveEvents()) {
  // event 自带 sessionId + seq
  if (event.type === 'SessionTerminated') {
    yield event
    return  // SDK 内部自动 return
  }
  if (event.type === 'SDKMessage' && event.data.type === 'result') {
    // turn 边界，可在此切换 UI 状态，但 loop 继续
  }
  // ...
}

// loop 结束的三种原因：
// 1. SessionTerminated 到达（dead / closed by another caller / idle TTL）
// 2. q.close() 调用（本地即时终止，不收终态）
// 3. transport 永久断连
```

v4.1 → v4.2 关键变更：

- **删除 `End` 事件**，删除"`End → return`"逻辑。
- **新增 `SessionTerminated`**，仅在 session 终态时 yield 一次然后 return。
- **`q.close()` 本地即时终止 generator**：closer 自身的 `receiveEvents` 不会看到
  `SessionTerminated{closed}`（终态广播仅供其它订阅者观察）。

### 6.2 subscribe / unsubscribe RPC

客户端 SDK 内部用 `wsCall(type, payload)` 包装：

- 自动生成 requestId
- 维护 inflight Map，按 requestId 路由 `*-response` 帧到对应 Promise
- 失败应答（`ok:false`）→ Promise reject
- 超时（默认 10s）→ Promise reject

### 6.3 onBufferGap 回调（可选）

```ts
q.onBufferGap(({ firstAvailableSeq, lastReceivedSeq }) => {
  // 业务决定:
  // a) 接受空洞从实时事件接续
  // b) q.close() + client.query({ options: { resume: { ... } } }) 重建会话
})
```

- SDK 不强制行为，把决定权交给业务层。
- 不在 `receiveEvents` 中 yield 特殊事件——保持 StreamEvent 类型纯净。

---

## 7. 配置（环境变量）

| 变量 | 默认值 | 含义 |
|---|---|---|
| `BEECODEAI_IDLE_TIMEOUT_MS` | `86400000` (24h) | session 空闲多久后 daemon 自动 close。设为 `0` 禁用 idle TTL |
| `BEECODEAI_KEEP_RECENT_TURNS` | `2` | buffer 保留最近 N 个 turn，更早的丢弃 |

- 非整数 / 越界值会打印警告并回退默认值。
- 顶层 lifecycle 测试通过 `Daemon` 构造参数 `idleTimeoutMs` 覆盖 idle TTL；buffer 保留策略在对应 Session 组件测试中直接注入，不经进程 env。

---

## 8. 与 v4.1 的破坏性变更速查

### 8.1 删除

- `End` StreamEvent 类型
- `BufferTruncated` 错误码
- `subscribed` 单帧型（应答帧名改为 `subscribe-response`）
- 事件信封顶层的 `sessionId` / `seq`（已搬到 event 内部）
- `streamId` 字段（v4.1 已删除，v4.2 文档明确不复活）

### 8.2 改动

- `subscribe` / `unsubscribe` 入站帧加 `requestId` 必填
- `subscribe` 应答由 `{type:'subscribed', sessionId}` 改为 `{type:'subscribe-response', requestId, ok, result|error}`
- `subscribe` 应答携带 `firstAvailableSeq` + `status`
- TerminalEvent 简化：仅 `dead` / `closed` 两种 reason
- `SessionDead` 错误码仅用于 HTTP RPC 路径

### 8.3 新增

- `SessionTerminated` StreamEvent 类型（`reason:'dead'|'closed'`，可选 `error`）
- `subscribe-response` / `unsubscribe-response` 出站帧
- `onBufferGap` SDK 回调 API
- `BEECODEAI_IDLE_TIMEOUT_MS` / `BEECODEAI_KEEP_RECENT_TURNS` 环境变量

---

## 9. 实施 PR 索引

| 阶段 | PR | 范围 |
|---|---|---|
| BPR-1 | #79 | Schema + 错误码（基础设施层） |
| BPR-2 | #80 | Daemon Buffer + Registry + Serializer + WS Handler |
| BPR-3 | #81 | 客户端 ws-transport + wire-client RPC 化 |
| BPR-4 | #82 | 客户端 SDK Query session-scoped 改造 |
| BPR-5 | #83 | E2E 测试 + env 配置 |
| BPR-6 | (this) | 文档 v4.2 |
| Final | — | feat → main PR |

---

## 10. 兼容窗口

无。daemon 与客户端 SDK 同步升级到 v4.2。v4.1 刚合并 main，无外部 release，回退方案是 revert
v4.2 的 main merge commit 回到 v4.1。
