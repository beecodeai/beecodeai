# Daemon 多 Runtime 生产异常诊断

- 日期：2026-08-23
- 对应任务：`beecodeai_616`
- 调查范围：CodeBuddy、Qwen Code、Kimi Code、历史 Session messages、Task 事件忙碌期投递，以及九种 Runtime 的现有验收覆盖
- 文档性质：生产只读排查与代码审计结论，不包含实现改动

## 1. 结论摘要

生产现象不是一个共同的“Runtime SDK 故障”，而是几类不同问题叠加：

| 现象 | 最终定性 | 是否为已确认代码缺陷 | 处理边界 |
|---|---|---:|---|
| CodeBuddy Session 启动时报 unavailable | 目标 AgentWorkdir 选择的 Node 24 环境没有安装 CodeBuddy；报错合理 | 否 | 在该 Workdir 实际选择的环境中安装 CLI |
| Computer 页面显示 CodeBuddy 可用，但 Session 启动失败 | Computer 全局 `runtimeInfo` 被误解成任意 Workdir 的可用性保证 | 是，能力模型/展示语义过粗 | 区分 Computer 全局可见与目标 Workdir 可启动 |
| CodeBuddy Worker 内再次解析 CLI | 与 Daemon 已收集的 AgentWorkdir 环境重复，存在理论时序分叉 | 是，代码质量问题；不是本次失败根因 | 让 Worker 消费同一份已解析环境或绝对路径 |
| Qwen Code Session 启动时报 unavailable | 生产目标环境找不到 `qwen`，属于安装/provisioning 缺失 | 否，尚无 adapter 协议缺陷证据 | 先正确安装，再运行真实验收 |
| 查看部分历史 Session messages 返回 `InvalidParams` | 历史 Message Store 查询错误依赖历史 Agent 仍是 Task 当前成员 | 是，明确根因 | 用最小 Session 归属查询解析 Message Store |
| Kimi 看似只完成两轮、疑似卡住 | Kimi SDK 原生 steer buffer 将多批消息续入同一业务 turn；实际已工作并输出 | 否 | 不应以 turn 数量直接判断丢消息 |
| 各 Runtime 对忙碌期新消息表现不同 | Daemon 没有统一声明 `native-steer` 与 `queued-turn` 的产品合同 | 是，跨 Runtime 合同缺口 | 明确能力并统一 durable acceptance 要求 |
| 本地/正式验收是否覆盖 steer | adapter 单测和部分 Worker verifier 有覆盖，但正式 Task-event 链路没有覆盖 | 是，验收缺口 | 增加真实 Task event 的统一 mid-turn 考卷 |

最重要的两点：

1. **本次 CodeBuddy 启动失败是正确结果。** 它等价于用户 SSH 登录后进入 AgentWorkdir 再执行 `which codebuddy`；该目录选择 Node 24，而 CodeBuddy 只安装在 Node 26 环境中。
2. **`session messages InvalidParams` 是独立的真实产品缺陷。** SQLite 数据没有损坏，失败来自 Server 在读取历史消息前额外加载 Agent Memory，并要求历史 Agent 仍是当前 Task 成员。

## 2. 调查边界与证据

本次结论来自四类证据：

- 生产 Session 状态、错误、Task event 与 Message Store 的只读查询；
- 生产主机上的登录 shell、目标 AgentWorkdir、mise Node 版本与 CLI 可见性实测；
- Daemon、Server 以及各 Runtime adapter 的当前 `main` 代码审计；
- 已安装 Kimi SDK 源码、现有 unit/integration/verifier/production acceptance 的覆盖审计。

本次没有修改生产数据，没有安装或卸载 Runtime，没有修改服务或配置，也没有提交实现代码。文档不记录凭证、连接串、秘密值或业务消息正文。

## 3. 先讲清楚系统实际怎么运行

### 3.1 Login environment 的三种 scope

Daemon 有三类登录环境快照：

| Scope | 缓存所有权键 | 典型用途 |
|---|---|---|
| Global | `global + canonical cwd` | Computer 全局探测、普通 cwd 命令 |
| Repo | `repoId + canonical cwd` | Repo 工作目录操作 |
| AgentWorkdir | `taskId + agentId + canonical cwd` | Runtime Worker 启动 |

这三类不是逐层叠加的 PATH。它们是三类独立缓存键，底层都使用同一个 collector：从固定最小环境启动 login shell，在目标 cwd 加载用户 profile、mise/asdf/nvm 等目录感知配置，最后收集完整环境。

因此，正确语义是：

```text
SSH 正常登录
  -> cd <AgentWorkdir>
  -> shell/profile 根据 cwd 选择工具链
  -> which <runtime-cli>
  -> <absolute-cli-path> --version
```

同一台电脑中，home 目录与项目 Workdir 可以得到不同的 Node 版本和 PATH。这不是异常，而是 mise 等版本管理器的正常行为。

### 3.2 Worker 的环境链路

Runtime Worker 启动前，Daemon 调用：

```text
getAgentWorkdirLoginEnvironment(taskId, agentId, workdir)
```

随后用该环境和同一个 Workdir cwd 启动 Worker。Worker 内的 `process.cwd()` 与 `process.env` 因而已经对应目标 AgentWorkdir。

CodeBuddy、Qwen 等 managed Runtime adapter 随后又调用 `resolveExternalProduct()`。该函数在 Worker 当前 cwd 中再次执行 login-shell 命令：

```text
which <command>
<absolute-path> --version
```

二次收集使用 Global cache namespace，而不是已经取得的 AgentWorkdir snapshot。只要 cwd、HOME、SHELL 和 profile 没在两次调用之间变化，实际结果相同；但重复收集不是理想的单一事实源。

### 3.3 Task event 到 durable checkpoint

当前投递链路是：

```text
Server Task events
  -> Daemon catch-up / live admission
  -> TurnQueue
  -> consumeEvents() 合并为 EventBatch
  -> RuntimeSession.prompt()
  -> started-turn 或 steered-turn
  -> EventBatch.commit()
  -> 推进 last_consumed_event_id
```

Daemon 已经做到“Runtime 返回接受状态后才推进 checkpoint”。缺口在于：各 Runtime 对“接受”的实际含义不同，有的立即注入当前 turn，有的只放入自己的队列等待后续 turn，但公共接口没有显式声明这种差异。

## 4. CodeBuddy：启动失败合理，能力展示存在独立问题

### 4.1 生产事实

失败 Session `3044` 在 Worker 启动阶段报错：

```text
CodeBuddy is unavailable: codebuddy is not installed or could not be started
```

它没有进入正常 Runtime 业务轮次，Message Store 没有写入业务消息。

生产主机确实安装了 CodeBuddy `2.119.4`，但它位于 mise 管理的 Node 26 全局 npm bin。Session 对应的 AgentWorkdir 存在 `.mise.toml`，进入该目录后选择 Node 24：

```text
home 目录：Node 26，可找到 codebuddy 2.119.4
AgentWorkdir：Node 24，找不到 codebuddy
```

在 AgentWorkdir 中分别使用 login shell 和普通 interactive shell，`command -v codebuddy` 都没有结果。这与 Worker 的最终判断一致。

### 4.2 为什么报错是合理的

Session 启动能力必须服从目标 AgentWorkdir 的环境。如果在找不到时回退到 home 目录下 Node 26 的 CodeBuddy，等于绕过项目锁定的工具链，会让实际执行不再等价于用户进入项目目录后直接运行 CLI。

因此以下做法都不正确：

- 把 Node 26 的全局 bin 强制追加到所有 AgentWorkdir PATH；
- 在 Workdir 找不到 CLI 时回退到 Daemon 全局路径；
- 仅因为 Computer 全局探测成功，就强制启动目标 Session。

正确的环境修复是把 CodeBuddy 安装到该 Workdir 选择的 Node 24 环境，并以在该目录执行 `codebuddy --version` 成功作为验收。

### 4.3 真正的产品问题：`runtimeInfo` 粒度过粗

Computer 级 `runtimeInfo` 在 Daemon 全局 cwd 探测，所以它会看到 home 环境中的 Node 26 CodeBuddy。这个事实只能表示：

> CodeBuddy 在该 Computer 的 Daemon 全局登录环境可见。

它不能表示：

> CodeBuddy 在这台 Computer 上的任意 Repo 或 AgentWorkdir 都可启动。

如果 UI 或创建流程把前者展示为后者，用户会先看到“可用”，启动时再得到 unavailable。这是能力模型与展示语义问题，不是 Session 路径解析错误。

### 4.4 代码质量问题：重复解析

Daemon 已为 Worker 收集 AgentWorkdir 环境，Worker adapter 又按相同 cwd 重新收集并解析 CLI。当前实测两者一致，所以它不是本次根因；但两次收集之间如果 profile、mise 状态或文件发生变化，理论上可能得到不同结果。

后续设计应让“目标 Worker 使用哪个 executable”只有一个事实源。无论采用传递已解析绝对路径，还是明确复用同一 snapshot，都不能改变“只看目标 AgentWorkdir 环境”的语义。

## 5. Qwen Code：已确认是生产安装缺失

Session `3048` 的错误是：

```text
Qwen Code is unavailable: qwen is not installed or could not be started
```

与 CodeBuddy 不同，本次没有在生产其他 Node 环境中发现 `qwen`。生产登录 PATH 和 Computer runtimeInfo 都找不到该 CLI。

当前应定性为 provisioning 缺失，而不是 Qwen adapter 协议错误。Session 同时保持 `desiredState=active` 和 `lastStatus=failed`，协调器会继续尝试恢复，因此日志会重复出现同一启动错误。

正确顺序是：

1. 在目标 AgentWorkdir 实际选择的环境安装 `qwen`；
2. 在该 Workdir 直接验证 `qwen --version`；
3. 再运行正式 Runtime 验收；
4. 只有安装后仍能复现协议或生命周期问题，才进入 adapter 修复。

在安装完成前，没有证据支持对 Qwen adapter 写猜测性补丁。

## 6. 历史 Session messages：明确的读取链路缺陷

### 6.1 生产复现

对生产 Daemon 直接查询：

- CodeBuddy Session `3044`：`Server request rejected: InvalidParams`；
- Kimi Session `3049`：`Server request rejected: InvalidParams`；
- Qwen Session `3048`：可以返回空消息页。

差异不在 Runtime 类型，而在历史 Session 对应 Agent 是否仍是当前 Task 成员。`3044` 和 `3049` 的历史 Agent 已被暂停或移除，`3048` 的 Agent 仍在当前成员集合。

Kimi `3049` 的 SQLite integrity check 正常，库内有 22,313 行。也就是说，消息数据存在且数据库未损坏，失败发生在打开 Message Store 之前。

### 6.2 根因链路

历史消息读取只需要确认 canonical Session 归属并计算本地路径：

```text
sessionId -> taskId -> tasks/<taskId>/sessions/<sessionId>.sqlite
```

但当前 `resolveMessageStorePath` 调用了完整的 `daemon/executionContext/get`：

```text
session messages
  -> resolveMessageStorePath
  -> daemon/executionContext/get
  -> sessionAuthority
  -> 加载 Task / Agent / Repo / referenced repos
  -> listAgentMemoryState
  -> 校验历史 Agent 是否仍是 Task 当前成员
  -> Agent 已移除时抛 InvalidParams
```

Server 的 execution context 是“启动/恢复活跃 Runtime 所需的完整上下文”，其中包含 Agent Memory。它不是历史 Message Store 定位接口。把两者复用在一起，导致历史数据的可读性错误依赖当前成员状态。

Daemon 客户端又把 Server 的具体错误压缩为：

```text
Server request rejected: InvalidParams
```

所以最终用户既看不到历史消息，也不知道真正失败原因。

### 6.3 正确修复边界

历史 messages 路径解析应使用最小 canonical binding 查询，只返回或校验：

- Session 存在；
- Session 属于当前 Computer；
- Session 的 canonical `taskId`；
- 如请求携带已知关系，则关系必须一致。

它不应：

- 加载 Agent Memory；
- 要求历史 Agent 仍在 Task 当前成员集合；
- 依赖 Runtime 是否还能启动；
- 依赖当前 Agent 配置或 provider。

只改善错误文案不能修复数据不可读问题。关联任务 `beecodeai_614` 处理 Goose 消息一致性，但不覆盖这条历史 Session ownership 链路。

## 7. Kimi：Runtime 实际正常，turn 数量造成误判

### 7.1 生产结果

Kimi Session `3049` 实际产生：

- 29 批 Task-event prompt；
- 2 个完成的业务 turn；
- 70 条 normalized SDK messages；
- 31 组 tool call/result；
- 4 条可见的任务评论输出。

第一轮约持续 4 分 28 秒。提醒事件随后触发第二次完成，Session 最终在空闲超时后正常关闭。它不是启动失败，也不是没有工作。

### 7.2 Kimi SDK 的 steer 语义

已安装的 `@botiverse/kimi-code-sdk` 在 active turn 中调用 `steer()` 时，不会立即开启新业务 turn，而是把输入追加到 `steerBuffer`：

```text
active turn 中收到 steer
  -> 追加到 steerBuffer
  -> step 开始前或模型 stop 后 flush
  -> 每条输入作为独立 user message 进入 context
  -> 若 stop 后仍有新 steer，则继续同一 business turn
```

所以首轮运行期间到达的 27 批事件被续入同一长 turn，符合 SDK 原生行为。已核对事件顺序和不同 event ID 均被保留。

### 7.3 Raw 数据量

该 Session 约有：

- 18,388 条 `thinking.delta`，约 2.16 MB；
- 603 条 `assistant.delta`，约 71 KB；
- 3,052 条 `tool.call.delta`，约 576 KB；
- 整个 SQLite 约 5.2 MB。

同期 MiMo 的 raw 内容体积更大，约 8.4 MB。因此仅凭 Kimi delta 条数较多，不能确认存在无界存储或重复写入缺陷。若要优化 raw 存储，应另做容量与查询性能基准，不能把本次现象直接定性为 bug。

### 7.4 最终定性

Kimi Runtime 本身没有发现崩溃或事件丢失。用户看到的异常来自两点：

1. 历史 messages 查询被当前成员校验挡住；
2. Kimi 的 native steer 会长时间延长当前 turn，而产品没有统一解释这种 Runtime 差异。

## 8. 九种 Runtime 的忙碌期投递语义

下表描述当前实现事实，不代表产品已经批准这些差异为长期合同。

| Runtime | busy 时的新输入 | 业务完成边界 | 主要失败/竞态行为 | 当前定向覆盖 | 真实 Task-event mid-turn 验收 |
|---|---|---|---|---|---|
| Claude | 持久 Query input stream 原生注入 | SDK `result` | closing/dead 时 dropped；interrupt 后重建 Query | 连续 prompt 单测；Worker verifier 偏重 interrupt 恢复 | 无 |
| Pi | SDK `steer` | `agent_settled` | steer 异常终止 Session | busy steer、settled 边界单测 | 无 |
| CodeBuddy | active query `streamInput` | Query `result` | query 已结束时回退新 turn；stream error 终止 | 状态机级 mid-turn 单测 | 无 |
| Codex | `turn.steer` | `turn/completed` | turn-id 失配会重同步/重试；无 active turn 时开启新轮 | 单测最完整；有直接 Worker mid-turn verifier | 无 |
| OpenCode | busy 使用 `delivery: steer`，idle queue | terminal step finish/failed | RPC 拒绝失败；本地已 idle 时排队 | lifecycle/steer 单测 | 无 |
| Kimi | SDK steer buffer，可能延长同一业务 turn | `turn.ended` | steer 错误终止 | synthetic emitter/steer 单测 | 无 |
| Goose | ACP 无 steer；InputInbox 排队逐轮执行 | ACP prompt 完成 | 进程/请求失败显式暴露 | multi-turn/interrupt 脚本，按顺序发送 | 无 |
| Qwen Code | 持久 SDK input inbox；每次 push 报接受 | SDK `result` | inbox 已关闭时 dropped；query stream failure 结束 | managed/loopback 与基础 adapter 覆盖，busy 合同较弱 | 无 |
| MiMo | OpenCode V1 InputInbox 排队逐轮执行 | `session.idle` 或错误终态 | server/stream failure 显式暴露 | 直接 Worker busy enqueue + interrupt | 无 |

### 8.1 为什么这不是单纯的实现差异

同一条 Task 评论流，在不同 Runtime 上会产生不同用户体验：

- Kimi 可能把后续评论继续并入当前工作，几分钟后才形成一个结果；
- Goose、MiMo 可能把评论排成多个后续 turn；
- 原生 steer Runtime 可能在当前推理中改变方向；
- busy 多 Agent Task 中，没有被 self-echo 过滤的评论会进入每个活跃 Runtime，各 Runtime 的响应时延、turn 数和 token/工具工作量因此不同。

所以不能用“prompt 数与 result 数是否一一相等”判断丢消息，也不能假设所有 Runtime 的 steer 都等价。

### 8.2 当前公共接口缺什么

公共接口目前只返回：

```text
started-turn | steered-turn | dropped | failed
```

它没有表达 Runtime 的调度能力属于哪一种：

- `native-steer`：输入进入当前活跃 turn；
- `queued-turn`：输入已持久接受，但等待后续独立 turn。

产品可以允许两种行为并存，但必须统一以下事实：

1. 每批 Task event 只被接受一次；
2. event ID 保持有序且可区分；
3. Runtime 明确接受后才能推进 durable checkpoint；
4. dropped/failed 必须显式暴露，恢复后可从 checkpoint 重投；
5. UI、状态和验收不能把两种调度模式混为一谈。

## 9. 现有正式验收的缺口

正式 Git Task acceptance 已覆盖多轮对话、工具调用、interrupt、resume/restart、Worker crash 和 close。但它的第二条评论是在检测到第一轮 `turn-ended(completed)` 后才创建：

```text
启动第一轮
  -> 等第一轮 completed
  -> 创建第二条评论
  -> 等第二轮 completed
```

因此它验证的是顺序 multi-turn，不是 Boss 关心的 busy/mid-turn 路径。

现有 adapter unit test 与直接 Worker verifier 只能证明局部方法或 Worker 行为，不能证明完整链路：

```text
Server 写真实 Task event
  -> Daemon catch-up/live admission
  -> checkpoint 去重
  -> Worker Runtime 接受
  -> Message Store 持久事实
```

目前九种 Runtime 都没有在同一正式制品、同一版考卷上通过这条生产链路。

### 9.1 最小有效的新考卷

1. 启动一个故意持续较久的首轮；
2. 首轮仍 active 时，通过 Server 创建两条真实 Task 评论；
3. 断言两个 event ID 都被 Runtime durable accepted，且恰好一次、顺序不变、可区分；
4. 按 Runtime 声明允许两种结果：
   - `native-steer`：继续当前 turn；
   - `queued-turn`：后续开启独立 turn；
5. 断言没有 event 在 Runtime 接受前提前 commit；
6. 对失败路径断言 checkpoint 未越过未接受事件，恢复后能够重投；
7. 使用同一最终 build 和同一考卷重跑所有支持的 Runtime。

这份考卷不应写死各 SDK 的工具名、模型名或内部事件名称。题目表达统一业务意图，评分只看公共 canonical 事实。

## 10. 关联任务与边界

### 10.1 `beecodeai_611`

该任务已完成并合入 [PR #684](https://github.com/beecodeai/beecodeai/pull/684)，修复 Pi Runtime 的完成边界、消息角色/tool result 投影和跨 run 状态隔离。

它解释了生产历史中 Pi 的部分异常计数，但不处理：

- CodeBuddy/Qwen 安装；
- 历史 messages 的当前成员耦合；
- 九 Runtime 的统一 mid-turn Task-event 验收。

### 10.2 `beecodeai_614`

该任务正在实施，Draft PR 为 [PR #685](https://github.com/beecodeai/beecodeai/pull/685)。范围是 Goose 消息无损转换、生命周期、分页、CLI、历史修复和正式验证。

它不处理历史 Session messages 调用完整 execution context 的问题，也不应在本任务中被重复实现或改动。

## 11. 生产数量应如何解读

Task `29569` 中观察到的 prompt batch / business result 数量：

| Runtime | Prompt batch | Business result | 说明 |
|---|---:|---:|---|
| Claude | 56 | 16 | 原生注入可让多批输入归入较少 turn |
| Pi | 65 | 71 | 含历史投影缺陷影响，不可作为当前合同基线 |
| Goose | 112 | 112 | queued-turn 行为更接近一批一轮 |
| Codex | 60 | 34 | 支持 active turn steer |
| OpenCode | 91 | 70 | busy steer、idle queue 混合 |
| Kimi | 29 | 2 | steer buffer 明显延长同一业务 turn |
| MiMo | 106 | 106 | InputInbox 顺序排队 |
| CodeBuddy | 0 | 0 | Worker 启动前失败 |
| Qwen Code | 0 | 0 | Worker 启动前失败 |

这些数字受 Runtime 调度语义、任务事件密度、历史 Pi/Goose 缺陷和 Session 生命周期共同影响。它们适合发现异常候选，不适合作为“结果数必须等于 prompt 数”的正确性判据。

## 12. 建议修复顺序

### P0：恢复历史消息可读性

先把 Message Store 路径解析从完整 execution context 中拆出。这个问题直接阻断用户查看已有数据，且与 Runtime 是否安装无关。

完成标准：

- 历史 Agent 被暂停、移除后，Session messages 仍可读取；
- canonical Session 归属不一致时 fail closed；
- 查询不加载 Memory，不要求当前 Task membership；
- HTTP page 与 SSE stream 使用同一最小 binding；
- SQLite 缺失、锁冲突等原有错误仍准确暴露。

### P1：修正 Runtime 可用性语义

保留 Computer 全局 runtimeInfo 也可以，但必须明确它只是全局可见性。目标 Session 的可启动性以 AgentWorkdir probe 为准。

同时收敛 Worker 内重复 CLI 解析，让 executable 只有一个事实源；不得新增全局 PATH fallback。

完成标准：

- Computer 全局可见与 Workdir 可启动不再混淆；
- CodeBuddy 在 Node 24 未安装时仍明确失败；
- 安装到 Node 24 后在同一 Workdir 可启动；
- profile/mise 目录感知行为与用户 SSH 后进入 Workdir 的结果一致。

### P1：补齐 Qwen provisioning 后再定性 adapter

先完成正确安装，再跑统一正式考卷。安装前不修改 adapter 协议逻辑。

### P1：定义公共 delivery capability

明确 `native-steer` 与 `queued-turn`，统一 exactly-once acceptance、顺序、checkpoint 和失败恢复合同。这里的 exactly-once 指 Daemon 对每个 Task event 的 Runtime 接受记录恰好一次，不承诺外部模型或工具的业务副作用天然 exactly-once。

### P1：补正式 mid-turn acceptance

把第 9.1 节考卷加入正式验收，并绑定同一最终制品。任何 Runtime 支持声明都不能拼接不同 build、不同考卷的历史结果。

## 13. 未确认的问题与非目标

以下事项本次没有证据支持，应避免误判或顺手打补丁：

- 没有证据表明 CodeBuddy adapter 的 `streamInput` 协议导致本次启动失败；
- 没有证据表明 Qwen adapter 在 CLI 正确安装后仍有协议错误；
- 没有证据表明 Kimi 丢失 Task event 或卡死；
- 没有证据仅凭 Kimi delta 数量就能认定存储失控；
- 不应把所有 Runtime 强制改成相同 turn 数；
- 不应通过全局 CLI fallback 掩盖 Workdir 安装错误；
- 不应只改 `InvalidParams` 文案而保留历史消息的错误权限依赖；
- 不在本任务重复 Pi `#611` 或 Goose `#614` 已有范围。

## 14. 关键代码索引

### Login environment 与外部 CLI

- `daemon/src/services/login-environment.ts`
- `daemon/src/services/login-shell.ts`
- `daemon/src/runtime/external-product.ts`
- `daemon/src/runtime/managed-runtime-registration.ts`
- `daemon/src/runtime/worker/runtime-worker-factory.ts`
- `daemon/src/runtime/worker/worker-entry-adapter.ts`
- `daemon/src/runtime/codebuddy/worker-adapter.ts`
- `daemon/src/runtime/qwencode/worker-adapter.ts`
- `daemon/src/runtime/manager.ts`

### 历史 messages

- `daemon/src/session-manager/session-manager.ts`
- `daemon/src/session-manager/session-composition.ts`
- `daemon/src/session-manager/server-client.ts`
- `server/src/daemon-context-routes.ts`
- `server/src/services/agent-memory.ts`

### Event delivery 与 acceptance

- `daemon/src/services/event-consumer.ts`
- `daemon/src/services/runtime-session-factory.ts`
- `daemon/src/session/turn-queue.ts`
- `daemon/src/runtime/shared/turn-oriented-session.ts`
- `daemon/src/acceptance/production/git-task.ts`
- `daemon/src/runtime/*/*RuntimeSession.ts`

### Kimi SDK 行为

- `daemon/src/runtime/kimicode/KimiCodeRuntimeSession.ts`
- `daemon/src/runtime/kimicode/converter.ts`
- 已安装 `@botiverse/kimi-code-sdk` 中的 `TurnFlow.steer()`、`flushSteerBuffer()` 与 stop continuation 逻辑

## 15. 最终判断

本次生产问题应拆成四条独立工作线：

1. **环境修复**：CodeBuddy 安装到目标 Workdir 的 Node 24；Qwen 安装到目标环境。
2. **历史数据读取修复**：Message Store 定位解除对 Memory 和当前成员身份的依赖。
3. **能力模型修复**：Computer 全局 Runtime 可见性不再被当作任意 Workdir 的启动保证，CLI 解析收敛成单一事实源。
4. **跨 Runtime 合同与验收**：允许 native steer 与 queued turn 两种行为，但统一事件接受、顺序、checkpoint、失败恢复和正式 mid-turn 考卷。

CodeBuddy 与 Qwen 的启动错误不应该被“兼容兜底”隐藏；历史 messages 和验收缺口也不应该被归咎于 Runtime SDK。按上述边界分别处理，才能既保留 Workdir 环境语义，又恢复历史数据可读性，并让九种 Runtime 的支持声明建立在同一套可验证事实之上。
