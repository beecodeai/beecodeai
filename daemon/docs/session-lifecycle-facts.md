# Session 生命周期事实（TurnStarted / TurnEnded / SessionTerminated）

本文件是 daemon 会话「turn 开始 / turn 结束 / 会话终态」三个状态的权威说明（任务 43414）。
权威实现见 `src/session/control-facts.ts`、`src/session/message-projector.ts`、`src/runtime/worker/worker-session.ts`。

## 命名规则：一个概念一个字符串

同一个字符串同时用作 **control fact 的 `type`**、**normalized 行的 `contentType`**、**client 事件名**，
且与 TS 类型名逐字一致：

| 概念 | 字符串 |
|---|---|
| turn 开始 | `TurnStarted` |
| turn 结束 | `TurnEnded` |
| 会话终态 | `SessionTerminated` |

`terminal` / `terminated` 不再有两种写法；`terminal` 只作为说明文字出现。

## 生产者：谁真正知道，就由谁产出

| 事实 | 生产者 | 触发点 |
|---|---|---|
| `TurnStarted` | prompt 直接驱动的 runtime → **worker**（`started-turn` 即真正开始） | `WorkerSession.performInput` |
| `TurnStarted` | 排队型 runtime（deepseekharness / kimicode / goose / mimocode）→ **adapter** | 从 `InputInbox` 取出输入、即将发起上游调用处，产出 `turnStarted` envelope（`src/runtime/shared/turn-started.ts`） |
| `TurnEnded` | worker | 该 turn 的 `result` 消息落库时，带上会话内单调 `turnId` |
| `SessionTerminated` | worker（优雅关闭 / 启动失败）或 daemon（worker 死亡 / driver fatal） | 与 normalized 行同一次 `append` 原子写出 |

排队型 runtime 的 `prompt()` 返回 `{ disposition: 'queued' }`：**接受输入 ≠ 开始 turn**，
daemon 不再用「提交了 prompt」推断状态。`PromptResult`
（`daemon/src/runtime/interface.ts`）的四种 disposition：

- `started-turn`：本次输入真正开始了一个 turn（prompt 驱动的 runtime，接受即开始）
- `steered-turn`：输入被 steer 进正在运行的 turn，不产生新 turn
- `queued`：输入被接受但排队，稍后由 adapter 的 `turnStarted` 宣告真正开始
- `dropped` / `failed`：未被接受（fail closed）

## 状态驱动

会话状态只由事实驱动（`src/session/sink-factory.ts`）：

- `TurnStarted` → `entry.status = 'turn-running'`，更新 `lastTurnAt`
- `TurnEnded` → `'idle'`（`turn-error` 时 `'turn-error'`）
- `SessionTerminated` 事实 → `SessionManager.observeRuntimeTerminal`（`src/daemon.ts` 的 `subscribeProjectedLifecycle`）；
  daemon 主动 stop 的路径仍由 `SessionManager.performStop` 收口

daemon **不再**在提交 prompt 时乐观置 running（旧的 `registry.markTurnRunning` 已删除）；
代价是连续 turn 之间有毫秒级 `idle` 空窗，换状态与事实严格一致。

## 按代不变式（`lifecycle_invariant_check` 的口径）

同一个 `sessionId` 的 Message Store 可以包含**多代**：会话 ended 后可被再次唤醒（同 sid 重新 ensure），
因此不变式都按「代」（上一个 `SessionTerminated` 之后 到 下一个，含）判定：

1. `turnId` 在代内严格单调；每个 id 恰好一对 `TurnStarted` / `TurnEnded`，且 started.seq < ended.seq
2. `closed` 终态前在途 turn 必须已收口；`dead` 终态来不及收口时用事实里的 `inFlightTurnId` 标注
3. 该代最后一条终态之后，同代内不得再有输出或 turn 事实
4. 状态与事实一致：`turn_running` ⇔ 存在 started 未 ended；`idle` ⇔ 无未结束 turn 且未终态

## 客户端事件与 fail-closed

- `TurnStarted` / `TurnEnded` 投影成同名 client 事件；Webapp **显式忽略**它们（不渲染）
- 终态只有一个 client 事件 `SessionTerminated`（由 normalized 行派生，payload `{reason, closeCause?, error?}`）
- `SessionTerminated` 事实**不**再投影成第二个终态事件
- 未知 control fact：**不投影**、丢弃 + 有界 warning（`src/session/message-event.ts`），
  不允许出现「除 X 之外的一切 fact 都当终态」这类兜底

## 历史数据

改名后的字符串只用于写入；读取端用一个集中的 legacy 别名表
（`LEGACY_LIFECYCLE_NAMES`，`src/session/control-facts.ts`）归一化旧 store 的行：
`turn-ended` → `TurnEnded`、`session-terminal` → `SessionTerminated`、`session_terminated` → `SessionTerminated`。
读取端对未知类型仍然 fail-closed（`MessageProjector.projectRow` / `normalized-message-event.ts` / `SessionManager.messages`）。
