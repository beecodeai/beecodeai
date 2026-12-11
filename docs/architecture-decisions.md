# 架构决策记录 (ADR)

## ADR-001: 不建立 shared schemas 共享包

**日期**: 2026-06-28
**状态**: 已采纳

### 背景

beecodeai 是一个 monorepo，包含两个独立包：

| 包 | 定位 | 通信方式 |
|----|------|----------|
| `daemon` | 电脑端接入器 | HTTP + WebSocket API |
| `webapp` | 手机 APP (APK) | 只连接 Server；不直连 daemon（Server 经反向隧道访问 daemon） |

两个包各自维护了自己的类型定义（`daemon/src/schemas/` 和 `webapp/src/lib/schemas/`），存在表面重复。讨论是否建立 `packages/shared/` 统一管理共享类型。

### 决策

**不建立 shared schemas 包，保持各包独立维护自己的类型定义。**

### 理由

1. **网络边界即契约边界**。前后端通过 HTTP/WebSocket 通信，API 接口本身就是契约。各自独立实现接口理解是正确的解耦模式。

2. **向后兼容是硬约束**。手机 APP 通过 APK 分发，用户不会随 daemon 更新而立即更新 APP。daemon API 变更必须保持向后兼容，共享类型不能消除这个约束。

3. **实际重复量很小**。表面上有 16 个同名文件，但其中 12 个是双方各自从 `@anthropic-ai/claude-agent-sdk` 的正常重导出（不是真正的代码重复）。真正需要对齐的 REST 接口类型只有约 300 行，手工维护成本远低于建立共享包的基础设施成本。

4. **避免跨边界耦合**。共享包会让 daemon 和 webapp 通过类型定义产生编译时耦合，改变一个字段需要同时修改三个位置（daemon + webapp + shared），破坏独立演进能力。

### 共享内容的判断标准

| 适合共享 | 不适合共享 |
|----------|------------|
| Method 路径常量 (如 `'task/create'`) | SDK 重导出类型 |
| ErrorCode 枚举 | Zod 运行时 schema |
| — | daemon 内部请求校验 (wire-inbound) |
| — | 业务配置类型 |

当前项目规模下，即使适合共享的内容（method 路径、error code）也暂时保持各自维护，**等到出现因类型不同步导致的 bug 时再重新评估**。

### 参考

- 该结论来自内部开发过程中的讨论记录。

## ADR-002: Server→Daemon 改为反向 WebSocket 上的 HTTP/2 隧道

**日期**: 2026-09-19
**状态**: 已采纳

### 背景

原先 Server→Daemon 是双向 HTTP：Daemon 注册时自报 `daemonUrl`，Server 存到 `computers.daemonEndpoint` 并主动回连。该地址由连接的源地址推导，会被部署形态（docker-proxy SNAT、反代、TLS 终端）改写，容易指错；同时 Server 必须能拨通 Daemon 端口，受防火墙与网络打通约束。

### 决策

**Daemon 主动出站建立长连，Server→Daemon 的全部调用走该隧道。**

- **传输**：Daemon→Server 的反向 WebSocket（`ws(s)://<server>/api/ws/daemon`）；WS 字节流承载标准 **HTTP/2** 双工（Server = h2 client，Daemon = h2 server）。选标准 HTTP/2 而非自研分帧：多路复用、per-stream 流控、`RST_STREAM` 取消都是协议能力，HTTP 头/状态语义保真，无自研端序/帧头。
- **寻址**：Server 按 `computerId` 在内存索引里找到隧道；不持久化、不使用 Daemon 地址。`computers.daemonEndpoint` 停止读写并标注 deprecated（不迁移、不删列）。
- **传输层与业务解耦**：Daemon 仍是 Hono HTTP app，Server 仍是 HTTP client 语义；传输失败映射到既有 `DaemonClientError`。业务协议零改动。
- **监听绑定（D3=A）**：Daemon listener 只绑 loopback，去掉入站端口暴露；本地 CLI/worker 仍走 `127.0.0.1`。Windows 程序级入站防火墙链随之删除，旧机器遗留规则惰性、由运维拆线时删除。
  - **在案偏差**：已批准的 D3=A 原文写「listener 绑 127.0.0.1（含 ::1）」，PR3 实际只绑 IPv4 loopback（`Bun.serve({hostname:'127.0.0.1'})` 不监听 `::1`，`localhost` 在本机也只解析到 IPv4；实测 `curl [::1]` 连不上、`ss` 只有 `127.0.0.1:<port>`）。当前所有本地消费者都硬编码 `http://127.0.0.1:<port>`，没有 `::1` 消费者；IPv4 loopback 已满足「不对外暴露 + 本地可用」。因此本改造按实现事实只写 IPv4 loopback，不为此加第二个 listener；如确需 IPv6 loopback 监听，另开功能任务。
- **同步升级**：所有端一次性同版本升级，无版本偏斜、无双模兼容；回滚 = 整栈同版本。

### 理由

1. 去掉「Server 必须能拨通 Daemon」的网络约束，跨 WAN / Tailscale / 反代都成立。
2. 协议标准、业务零改动，代码量少于自研 mux。
3. 认证集中在 WS 升级头，拒绝用 close code 表达，错误语义可观测。

### 已知取舍

- Bun `node:http2` 兼容层是主要风险（官方自述 94% Node 测试通过，部分 option 被忽略）；用契约测试 + 长跑 soak + 钉版本 + 明确退路（TCP-over-WS）兜底。
- 单 Server 进程假设：隧道索引在单进程内存；水平扩展需 sticky/共享总线，当前单容器单进程成立。
- 链路饱和时大流仍可能有 HOL；per-stream 流控只保证小请求延迟有界、可与大流交错。

### 参考

- daemon - server 改成 websocket 长连接的内部讨论。
- [HTTP API 规范](http-api.md) §6、[Daemon 部署手册](deploy-daemon.md)「监听地址与端口」

## ADR-003: 重复任务关闭滚动与跟进提示

**日期**: 2026-11-20
**状态**: 已采纳

### 背景

重复任务到点触发时，旧实现已触发且空闲会关闭旧实例并创建继任，但旧实例仍保留 `isRecurring=true`；关闭后重开可能与继任实例形成两条重复任务。另一个问题是新实例启动时不知道上一实例还有未处理评论、未验收呈报或未完成事项，容易漏事。

曾考虑让旧实例保持 open、另开新实例（fork），但“一周不看”时 acceptance/done 会每天留下一个 open 普通任务，活动列表大量堆积。周期工作更适合关闭归档。

### 决策

1. **重复任务的描述就是常设提案**。首次触发在当前实例上执行；已触发且空闲时关闭旧实例、创建并触发继任实例。正在跑时定时只推进 `nextRunAt` 跳过，人工触发报 `RunAlreadyActive`，不杀正在跑的 turn。
2. **旧实例关闭后变成普通任务**：`isRecurring=false`、`nextRunAt=null`；`recurrenceRule`/`dtstart`/`recurringAgentIds` 保留作历史，不参与调度。永久关闭和归档库关闭同样归一，不产生继任。
3. **触发统一进入实施阶段**：不再只把默认 `discussing` 改成 `developing`。历史 43603 的 guard 是为了不覆盖显式 reviewing/acceptance；现在产品规则改为“触发即执行”，触发统一 `developing`。
4. **新实例第一次触发带跟进提示**：`task_triggered.content` 写
   `提示：先检查[上一任务实例](mention://task/<旧ID>)的遗留事项，纳入当前任务一并处理；需要负责人决定的，在本任务重新呈报；`
   只在新实例第一次触发且存在上一实例时写；当前实例待办触发不写。该 content 由 Webapp 现有事件展示逻辑展示，不做特殊处理。
5. **成员变更并进触发事件**：`agents_updated` 合并为 `task_triggered.agentChanges`，触发路径不再单独写一条成员事件；用户手动分配/暂停/换角色仍使用 `agents_updated`。
6. **不做数据迁移**：历史 closed 重复任务不批量改；在该任务 `reopen` 时归一为普通任务（`isRecurring=false`、`nextRunAt=null`），避免重开双跑。

### 理由

- 一个系列始终只有一个 open 任务，关闭实例进 closed 归档，不堆活动列表。
- 跟进提示让新实例先处理旧实例遗留，减少“关掉就忘”的遗漏。
- 合并成员事件后，触发只产生一条 `task_triggered`，会话规划只跑一次；事件数从 6 降到 5。
- 不批量迁移历史数据，重开时收敛，避免一次不可逆的批量改数据。

### 已知取舍

- 旧实例的待验收会归档，不能原地确认；由新实例的跟进提示重新呈报。
- 跟进 content 会进入时间线和搜索索引，用户可见；这是现有 content 展示逻辑的自然结果。
- 历史 closed 重复任务在重开前可能仍显示重复标记；不调度，重开后归一。
- 忙时跳过意味着正在跑的那一轮不额外排队；人工触发会明确报错。

### 参考

- 任务 45009「关于重复任务的重开机制问题」；任务 43603「重复任务触发后应当进入实施阶段」。
- 代码：`server/src/recurring-task.ts`、`server/src/task-events.ts`、`daemon/src/services/event-formatter.ts`、`webapp/src/components/tasks/system-event-card.tsx`。

## ADR-004: 数据库锁的判据、全局加锁顺序与进程内锁边界

**日期**: 2026-12-11
**状态**: 已采纳

### 背景

治理前 Server 里有 48 处 `SELECT ... FOR UPDATE`、6 处 advisory lock，另有 25 处进程内串行/单飞（本次治理后实测 37 处行锁、5 处 advisory）。四种目的混在同一种写法里：防并发写冲突、保证唯一/幂等、串行化外部副作用、单例资源。结果是没人能判断哪把锁能删、哪把删了会丢数据。

同时有 3 条反向加锁顺序会真的死锁（并发时用户看到 409「数据对象发生冲突」）：换库 ↔ 移除成员、只换团队 ↔ 删库、任务 ↔ 会话。死锁的根因是**加锁顺序**，不是锁多。

### 决策

**1. 保留一把锁必须同时满足三条**（答不出任何一条就删）：

- 不变量用户看得见：并发两次会丢数据（评论、成员、凭证授权、会话）或看到错状态（阶段、任务归属）。
- 并发窗口真实存在：同一进程的请求会交错。
- 没有更简单的等价物：唯一索引、条件 UPDATE、原子表达式、读侧过滤、outbox 重试都表达不了。

**2. 能删的五种形态**：没有保护对象 / 同一事务重复加锁 / 读出只为判断而写本身条件式 / 幂等单字段写 / 路径必然失败。

**3. 全局加锁顺序**（新代码必须遵守；违反就是死锁风险）：

| 关系 | 顺序 | 落点 |
|---|---|---|
| 代码库 ↔ 团队 | 先库、后团队 | `repo/update` 换团队 |
| 代码库 ↔ 任务 | 先库、后任务 | 建任务、换库、删库 |
| 团队 ↔ 任务 | 先团队、后任务 | 删团队、移除成员 |
| 任务 ↔ 会话 | 先任务、后会话 | 事件写入、`repo/update` 换团队、`contextReset` |
| 电脑 ↔ Agent ↔ 任务 ↔ 会话 | 按此先后 | 删电脑、删 Agent |
| 任务 ↔ 任务 | 按 id 升序 | `lockTaskRows`；多行写入点（`repo/delete`、`repo/update` 换团队）也要先批量锁 |

新增团队锁的最晚位置：**在动该团队下的任务/会话之前**。放到写 `repos.teamId` 之前才取，顺序就变成「库 → 任务 → 会话 → 团队」，与「团队 → 任务」成环。

**4. 「对象进入团队」只在两个入口保证**：`repo/update` 换团队、`repo/create`。任务侧不再各自锁团队——任务要落的库已被锁住，而有活库的团队删不掉。

**5. 非数据库锁不占数据库连接**：进程内锁的等待只影响同一个 key，不会把整站拖住；因此治理重点是行锁。进程内锁的边界要写清：**只在单 Server 进程内成立**，一部署多进程时必须换成 advisory。Gitea 外部收敛已改为不排队（见 ADR-005）：按对象快照复核 + outbox 重试；只保留「同库镜像增删 vs 删除/归档」一把窄锁，边界仍是单进程。

**6. 外部副作用不进事务**：事务里只写库 + outbox，网络/文件投递在提交后执行并可重试（Gitea、搜索已这么做）。主机版只有 1 个数据库连接，事务跨网络会把整站等到超时。

### 为什么这一版没有把行锁改成条件更新

「单行/单数组读改写」看起来都能改成带谓词的条件 UPDATE，但逐处算账后 11 处全部保留行锁：它们都是低频操作、事务里只读写数据库、除 `contextReset` 外都不在任何死锁环里；而条件更新要额外写「谓词 + 未命中读回 + 错误映射」，其中任务凭证数组还要把审计从整数组改成按 id（用户可见变化）。**行锁是一行代码，语义一眼看得懂**，在这里代价大于收益。

判断边界：哪一处将来出现「锁被长时间持有」或「同一事务里跨表追加锁」的真实证据，再单独改造，并带上并发用例。

### 已知取舍

- 同一团队的「建库 / 换团队」会串行（两把团队锁），两者都低频。
- 池上限 1 的主机版里行锁本身空转，本次改动的价值在并发形态（池 5）；单连接形态的问题不是锁多，而是事务长。
- 进程内锁不跨进程：多进程部署前必须先换掉 `gitea-push-mirror-lock` 这类按 key 的 promise 链。

### 参考

- 任务 45720「锁治理：盘点并清理不必要的锁，按最终一致性重设计」。
- 代码：`server/src/gitea-push-mirror-lock.ts`、`server/src/task-events.ts`（`lockTaskRows`）、`server/src/task-repo-change.ts`、`server/src/repo-routes.ts`、`server/src/daemon-context-routes.ts`。
- 相关：任务 45721「advisory 锁的问题」、任务 45715「主机版首跑创建 Agent 报错」。

## ADR-005: Gitea 外部收敛不排队，按对象快照复核 + outbox 重试

**日期**: 2026-12-12
**状态**: 已采纳

### 背景

内置 Gitea 的写操作原先有三套进程内串行器（按 repoId 的 `tails`、按 teamId 的 `queues`、镜像同步单飞）和两条收敛路径（请求内 `syncRepo`/`syncTeam`、worker 消费 `giteaSyncOutbox`）。团队链让同团队的不同库互相等待：Gitea 慢或不可达时，第二个用户操作排在第一个 20s 之后，叠加超过客户端超时。同时建库/改名不登记 outbox，收敛前崩溃会让仓库永久停在 `gitUrl=null`。

### 决策

1. **事务只写本地 + outbox**：生命周期变更在同一事务写业务行与 `giteaSyncOutbox`（revision+1）；网络请求一律在提交之后（沿用 ADR-004 §6）。
2. **收敛不排队**：同一对象的请求内收敛与 worker 收敛可以并发；结束前重读「期望状态快照」并与开始时比较，任一变化就按最新状态重来，直到「应用后快照与 revision 都没变」才按 revision CAS 销账。
   - repo 收敛比较：仓库名、所属团队、团队名/负责人/成员集合。
   - team 收敛比较：团队名/负责人/成员集合，以及它挂过和摘过的每个库的名称/归属。
   - 快照不依赖对方的 outbox 行是否已被销账，避免「两边 revision 都是 null、旧写永不重跑」。
3. **手动入口也先登记**：重试创建、团队同步按钮先 enqueue，再收敛；失败留行给 worker。
4. **唯一的进程内窄锁**：同一代码库的「镜像增删」与「删除/归档」互斥，保证 fail-closed 的停镜像不会被并发加镜像穿透；不参与普通收敛。
5. **额度**：收敛在调用方传入的 deadline 内按轮重试，超时把行留给 worker 退避重试；worker 仍单实例串行，只跑后台。

### 后果

- 不同库、同团队不同库、甚至同一对象的并发操作都不互相等待；代价是并发时重复的外部调用（对象量级只有几百个库，可接受）。
- 外部写必须容忍「已达成」状态，并有幂等/错误映射兜底；Gitea 1.27.3 的实测见任务 45729 事件 317545。
- 团队仓库做双向对账：撤销「能对应到本部署某个库、但该库已不属于本团队」的挂载；对应不到本地库的手工挂载不动。
- 已知残余：远端仓库已建、本地映射未写入之间崩溃且库被并发删除，会留无映射孤儿仓库，需要手工删；同一 URL 并发双击添加镜像仍有极小双条窗口。

### 参考

- 任务 45729「代码同步（Gitea）：统一按 Outbox 收敛的方案研究」；任务 45720「锁治理」。
- 代码：`server/src/gitea-converge-runner.ts`、`server/src/gitea-sync.ts`、`server/src/gitea-team-sync.ts`、`server/src/gitea-sync-worker.ts`、`server/src/gitea-sync-outbox.ts`。
