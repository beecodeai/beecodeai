# Session 生命周期事实与运行时信号（TurnStarted / InputConsumed / TurnEnded / SessionTerminated）

本文件是 daemon 会话「turn 开始 / 输入消费 / turn 结束 / 会话终态」的权威说明（任务 43414、43439）。
权威实现见 `src/session/control-facts.ts`、`src/session/message-projector.ts`、
`src/runtime/worker/worker-session.ts`、`src/runtime/shared/turn-started.ts`。

## 运行时信号：RuntimeOutput 只有 3 个字段

`RuntimeOutput`（`src/runtime/interface.ts`）**只有 `raw` / `normalized` / `rawContentType`
三个字段，禁止再加字段**（历史教训：`turnStarted` / `continuationPrompt` 曾作为信封字段）。

生命周期/框架信号一律以 **raw control fact** 形式挂在 `raw` 上
（`rawContentType: 'control_fact'`），框架在 worker / 进程内 sink 边界按 `raw.type` 识别并物化 durable 事实：

| 信号 | 含义 | 框架动作 |
|---|---|---|
| `TurnStarted` | 一个 turn 真正开始 | 分配 `turnId`，落 durable `TurnStarted` 事实 |
| `InputConsumed(inputId)` | 某条输入被真实取队/送达 | 落 durable `InputConsumed` 事实，driver 据此提交水位 |
| `ContinuationRequested(text)` | 本 turn 终态后要入队的合成 prompt | 缓存后并入本轮 `TurnEnded.continuationPrompt` |

`TurnEnded` **仍是框架单点物化**：由 adapter 产出的终态 `result` 归一化消息驱动
（`worker-session` 映射 outcome / error / interrupted），不让各 adapter 直产事实——
outcome 映射只留一个家，避免声明漂移。

**以后新增信号**：先定义 SignalType（Pascal，与事实/概念同名），在 `turn-started.ts` 登记构造器，
并在 `worker-session` 与 `sink-factory` 的边界识别处加分支；**不得给 `RuntimeOutput` 加字段**。

## 命名规则：一个概念一个字符串

同一个字符串同时用作 **control fact 的 `type`**、**normalized 行的 `contentType`**、
**client 事件名**，且与 TS 类型名逐字一致：

| 概念 | 字符串 |
|---|---|
| turn 开始 | `TurnStarted` |
| 输入消费回执 | `InputConsumed` |
| turn 结束 | `TurnEnded` |
| 会话终态 | `SessionTerminated` |

`terminal` / `terminated` 不再有两种写法；`terminal` 只作为说明文字出现。

`ContinuationRequested` 是 **transient 信号，不落库为独立事实**：它的 durable 表示是
`TurnEnded.continuationPrompt`（一个语义只留一条事实）。

## 生产者：谁真正知道，就由谁产出

| 事实 | 生产者 | 触发点 |
|---|---|---|
| `TurnStarted` | **adapter** 产信号，**框架**物化事实 | adapter 在其 turn 真正开始处产出 `turnStartedOutput()`（prompt 直接驱动的 runtime 在接受即开始；排队型 runtime 在从 `InputInbox` 取队、即将发起上游调用处）；worker / sink 分配 `turnId` 并落 durable 事实 |
| `InputConsumed` | adapter 产信号，框架落 durable 事实 | adapter 在**受理/取队即已持久化**处产出 `inputConsumedOutput(inputId)`（deepseekharness 有两条证据：`session/prompt` 回包成功，或插件在 `agent/inbox/spliced` 落盘时发出的 `input.consumed`——二者都表示消息已持久化进 inbox，adapter 按 inputId 去重后产出一条；claude/pi/turn-oriented 在 `prompt()` 内同步产；goose/kimicode/opencode 在取队处产）；driver 已提前 `waitForInputConsumed(inputId)` |
| `TurnEnded` | worker | 该 turn 的 `result` 消息落库时，带上会话内单调 `turnId` |
| `SessionTerminated` | worker（优雅关闭 / 启动失败）或 daemon（worker 死亡 / driver fatal） | 与 normalized 行同一次 `append` 原子写出 |

`prompt()`（`src/runtime/interface.ts`）只回答三种结果：

- `accepted`：已被 runtime 受理；**消费回执由 `InputConsumed(inputId)` 给出**。受理点是否等于持久化点由各 adapter 决定：prompt 直接驱动的 runtime（claude/pi/turn-oriented）在 `prompt()` 内同步产；deepseekharness 在 DSH 同步 durable splice 时产——回包成功或插件 `input.consumed` 任一先到即受理（二者等价，按 inputId 去重）；排队型 runtime（goose/kimicode/opencode）在取队处产
- `dropped`：未被接受（`session-closing` / `session-dead`），fail closed，不提交水位
- `failed`：执行失败，fail closed（`markSessionFailed`）

driver（`src/services/runtime-session-factory.ts`）先注册 `waitForInputConsumed(inputId)`
再调 `prompt()`，避免回执先到被漏掉；收到回执后才 commit 水位。**等待没有时间上界**：
回执只在确定性事实处 settle（`consumed` / 会话 close·dead 的 `unavailable`），不靠超时猜
runtime 是否健康。回执前 close / dead → 不 commit，恢复后按 at-least-once 重投。
turn-terminal hold 只为非 steer 型 runtime 保留：commit 后等本轮终态再 drain 下一批；
steer 型 runtime 不等。

## 状态驱动

会话状态只由事实驱动（`src/session/sink-factory.ts`）：

- `TurnStarted` → `entry.status = 'turn_running'`，更新 `lastTurnAt`
- `TurnEnded`：
  - 成功且没有后台子代理/命令 → `'idle'`
  - 成功且仍有后台子代理/命令 → `'background_running'`
  - `outcome=turn-error` → `'turn_error'`（失败优先，后台任务不覆盖）
- `SubagentActivityChanged` / `JobActivityChanged`：
  - 空闲时进入 `'background_running'`
  - 最后一个后台任务结束、且没有 turn / 子代理 / 命令时回 `'idle'` 并触发收口检查
- `InputConsumed` → 内部回执，只推进事件水位，**不进 Webapp 消息流**
- `SessionTerminated` 事实 → `SessionManager.observeRuntimeTerminal`（`src/daemon.ts` 的 `subscribeProjectedLifecycle`）；
  daemon 主动 stop 的路径仍由 `SessionManager.performStop` 收口

daemon **不再**在提交 prompt 时乐观置 running（旧的 `registry.markTurnRunning` 已删除）；
代价是连续 turn 之间有毫秒级 `idle` 空窗，换状态与事实严格一致。

生命周期判定（空闲回收、自动上下文重置、停滞检测、收口触发）用
`turnActive || subagentActive || jobActive`（`SessionEntry` 的 `hasActiveWork`），
不要用展示状态：`turn_error` 时仍可能有后台任务在跑。

命名：会话状态统一 snake_case（`turn_running` / `turn_error` / `background_running`）；
`TurnEnded.outcome`（`completed` / `turn-error`）和 runtime 适配器内部 status 是另外两类值，
不使用这套命名。旧 Message Store 的 `closeInfo.status` 横线值在读取时归一。

## 改状态值时的检查方法

改会话状态取值（新增、改名、删除）时，先列出这个值的全部消费者：
`status ===` 判定、出站/入站 schema、心跳与资源接口映射、生命周期决策
（空闲回收、自动重置、停滞检测、收口触发）。逐个推演每个新取值下的行为，再补组合用例；
不要只扫字符串出现的位置。`turn_error + 后台任务` 这类组合只有按消费者推演才会出现。

## 按代不变式（`lifecycle_invariant_check` 的口径）

同一个 `sessionId` 的 Message Store 可以包含**多代**：会话 ended 后可被再次唤醒（同 sid 重新 ensure），
因此不变式都按「代」（上一个 `SessionTerminated` 之后 到 下一个，含）判定：

1. `turnId` 在代内严格单调；每个 id 恰好一对 `TurnStarted` / `TurnEnded`，且 started.seq < ended.seq
2. `closed` 终态前在途 turn 必须已收口；`dead` 终态来不及收口时用事实里的 `inFlightTurnId` 标注
3. 该代最后一条终态之后，同代内不得再有输出或 turn 事实
4. 状态与事实一致：`turn_running` / `background_running` / `turn_error` 的切换只由
   `TurnStarted`、`TurnEnded`、`SubagentActivityChanged`、`JobActivityChanged` 驱动；
   生命周期判定另用活动标志（见上）

## 客户端事件与 fail-closed

- `TurnStarted` / `TurnEnded` 投影成同名 client 事件；Webapp **显式忽略**它们（不渲染）
- `InputConsumed` 不投影、不广播（`src/session/message-event.ts` 返回 `null`，且不产生 warning）
- 终态只有一个 client 事件 `SessionTerminated`（由 normalized 行派生，payload `{reason, closeCause?, error?}`）
- `SessionTerminated` 事实**不**再投影成第二个终态事件
- 未知 control fact：**不投影**、丢弃 + 有界 warning（`src/session/message-event.ts`），
  不允许出现「除 X 之外的一切 fact 都当终态」这类兜底

## 历史数据

改名后的字符串只用于写入；读取端用一个集中的 legacy 别名表
（`LEGACY_LIFECYCLE_NAMES`，`src/session/control-facts.ts`）归一化旧 store 的行：
`turn-ended` → `TurnEnded`、`session-terminal` → `SessionTerminated`、`session_terminated` → `SessionTerminated`。
读取端对未知类型仍然 fail-closed（`MessageProjector.projectRow` / `normalized-message-event.ts` / `SessionManager.messages`）。
