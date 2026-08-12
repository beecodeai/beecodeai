# 多 Runtime 支持 — 架构设计与实施规划

## 1. 目标

将 beecodeai daemon 从单一 Claude Code SDK 依赖改造为支持多种 AI Agent Runtime 的开放架构。

- **Claude Code**：保留 claude-agent-sdk 深度集成（子 agent、thinking、hooks、MCP 全能力）
- **Codex / OpenCode / CodeBuddy**：通过各自官方 SDK 直接接入
- **Kimi / Gemini / Goose / Copilot / Qwen / Trae 等 13+ Agent**：通过 ACP 协议通用通道接入

**核心原则**：
- Claude Agent 是事实标准 → 内部格式对齐 Claude SDKMessage（覆盖最广，不阉割）
- ACP 是协议标准 → AcpRuntime 接入通道（连接其他 Agent）
- 各 Runtime 原生持久化 → daemon 读时统一适配到 Claude SDKMessage 格式
- 前端消息渲染零改动 → wire format 保持 SDKMessage

---

## 2. 架构设计

### 2.1 整体架构

```
                     ┌──────────────────────────┐
                     │    IRuntimeSession        │
                     │  prompt() / interrupt()   │
                     │  messages(): AsyncIterable│
                     │      <SDKMessage>         │
                     └──────┬───────┬───────────┘
                            │       │
        ┌───────────────────┼───────┼───────────────────┐
        │                   │       │                   │
  ┌─────▼──────┐ ┌──────────▼┐ ┌───▼────────┐ ┌────────▼──────┐
  │  Claude    │ │  Codex    │ │ OpenCode   │ │ CodeBuddy     │
  │  Runtime   │ │  Runtime  │ │ Runtime    │ │ Runtime       │
  │            │ │           │ │            │ │               │
  │ SDK 直通   │ │ SDK 直通  │ │ SDK 直通   │ │ SDK 直通      │
  │ SDKMessage │ │ Item→     │ │ Part→      │ │ Message→      │
  │   (直出)   │ │ SDKMsg    │ │ SDKMsg     │ │ SDKMsg        │
  └─────┬──────┘ └─────┬─────┘ └──────┬─────┘ └──────┬────────┘
        │               │             │               │
        └───────────────┼─────────────┼───────────────┘
                        │             │
               ┌────────▼─────────────▼──────────┐
               │       AcpRuntime                │
               │  @agentclientprotocol/sdk       │
               │  SessionUpdate → SDKMessage     │
               │                                 │
               │  Gemini / Kimi / Qwen / Trae /  │
               │  Copilot / Goose / Devin / ...  │
               └────────────────┬────────────────┘
                                │
              ┌─────────────────▼─────────────────┐
              │   统一产出: SDKMessage              │
              │   ├─► SessionStreamBuffer (实时)    │
              │   └─► WebSocket → webapp (不变)    │
              └──────────────────────────────────┘
```

### 2.2 覆盖范围

| # | Runtime | 接入方式 | 覆盖范围 | 优先级 |
|---|---------|---------|---------|--------|
| 1 | **ClaudeRuntime** | `@anthropic-ai/claude-agent-sdk` | Claude Code | P0 |
| 2 | **CodexRuntime** | `@openai/codex-sdk` | Codex | P1 |
| 3 | **OpenCodeRuntime** | `@opencode-ai/sdk` | OpenCode + KiloCode + Tencent Source + 460+ forks | P2 |
| 4 | **CodeBuddyRuntime** | `@tencent-ai/agent-sdk` | CodeBuddy Code | P3 |
| 5 | **AcpRuntime** | `@agentclientprotocol/sdk` | Gemini CLI / Kimi / Qwen / Trae / Copilot / Goose / Devin / Mistral / Droid / Cline / GLM Agent / Auggie... (13+) | P3 |

### 2.3 Managed Runtime 与 Worker 边界

当前九个 Runtime 都在受管 Worker 中执行。`src/runtime/managed-runtime-manifest.ts` 是
Runtime 类型和静态展示元数据的唯一真源；它保持纯数据，不导入 SDK、Worker adapter
或进程内 handler。Daemon 注册、session factory、resume 判定、Worker 协议 schema、
acceptance 覆盖均从该 manifest 派生。

Daemon 和 Worker 各自保留进程内的穷尽定义表：Daemon 的版本探测与 Worker start-config、
进程环境、artifact cleanup，以及 Worker 的 lazy adapter loader 都以
`Record<ManagedRuntimeType, ...>` 校验完整性。SDK 和 adapter 只在选定 Runtime 的 Worker
内动态加载；未知或缺失的 runtimeType 在 schema、factory 和 adapter 边界明确拒绝，
不会回退为 Pi 或 OpenCode。

通用基础设施使用 `runtime-worker-factory.ts`、`runtime-worker-supervisor.ts` 和
`verify-runtime-worker*.ts` 命名。`runtime/<name>/worker-adapter.ts` 仍是 Runtime 专有层，
负责 SDK 构造、resume 分类和该 Runtime 的清理语义。

Worker 环境分为两个边界：

1. daemon 用 `HOME/USER/LOGNAME/SHELL/locale` 和固定系统 `PATH` 启动 `/bin/bash -lic`；固定
   `PATH` 只作为无污染的 login seed，最终 Runtime PATH 取用户 login profile 的输出，再前置
   session wrappers 与当前 daemon `bin`。
2. login profile 执行后统一删除全部 `BEECODEAI_*` 以及 daemon 监听用的 `HOST/PORT`；
   Provider env 也禁止使用 `BEECODEAI_*` 保留键。普通 Worker、Runtime、终端和 repo
   initialization 因而不持有部署选择器或任务身份。

需要访问控制面的 `beecodeai` 命令由 session 私有 wrapper 提供。wrapper 仅对该 CLI 进程注入
`BEECODEAI_DAEMON_URL`、`BEECODEAI_AGENT_ID`、`BEECODEAI_TASK_ID`，并通过绝对路径执行当前
daemon 的真实 CLI；变量不会扩散回父 shell 或后续真实 `git/gh` 进程。daemon-owned artifact
路径（如 wrappers、OpenCode config、Codex model catalog）由 daemon 计算后通过 Worker bootstrap 显式传递，Worker
不根据部署环境变量重建路径。

### 2.4 Runtime Session 边界

```typescript
// daemon/src/runtime/interface.ts

interface IRuntime {
  readonly id: string
  readonly name: string

  createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession>
  canResume?(sessionId: string, workdir: string): Promise<boolean>
}

interface IRuntimeSession {
  readonly sessionId: string
  readonly runtimeSessionId: string

  // SDK 进程内的完整输出流
  messages(): AsyncIterable<RuntimeOutput>

  // SDK 进程内控制
  prompt(input: RuntimeInput): Promise<PromptResult>
  interrupt(): Promise<void>
  close(): Promise<void>
  getContextUsage?(): Promise<RuntimeContextUsageResult>
}

interface RuntimeSessionHandle {
  readonly runtimeSessionId: string
  prompt(input: RuntimeInput): Promise<PromptResult>
  interrupt(): Promise<void>
  close(): Promise<void>
  getContextUsage?(): Promise<RuntimeContextUsageResult>
}
```

**设计要点**：
- `IRuntimeSession` 是 SDK 所在进程的完整接口，保留输出流；它不继承 `RuntimeSessionHandle`。
- Daemon Session 编排只持有最小 `RuntimeSessionHandle`，不得通过类型窄化取得 SDK session 或 Runtime 内部对象。
- local Handle（当前 `LongLivedSession`）组合一个 `IRuntimeSession`，在内部消费 `messages()`，通过 sink 写 Messages store；每次提交均由 `MessageProjector` 从 committed seq 区间投影广播与状态。
- 未来 Worker Handle 组合控制 HTTP client；输出同样不经过 Handle，而由 Worker 写入消息存储并通知 Daemon 投影同一 committed seq 区间。
- Handle 不承载 `messages()`、runId、mode、status、done、start、PID、port、ResourceScope、Task、DB 或 cursor。
- `runtimeSessionId` 在 `IRuntime.createSession()` 成功后同步存在，factory 在注册 Handle 前持久化到 `sessions.runtime_session_id`。

### 2.5 消息持久化策略

当前的 per-session Messages SQLite 是 daemon history/realtime 的唯一事实源：raw 行完整保存 Runtime fact event，normalized 行是对外 wire 投影；`MessageProjector` 只读已提交 seq 区间并驱动实时效果。详细契约见 [message-store.md](message-store.md)。本节以下的 Runtime 原生历史方案是早期设计资料，不描述现行 `session/getMessages` 路径。

**不复用 daemon 自建存储，复用各 Runtime 原生持久化**：

| Runtime | 历史查询方式 | 可靠性 |
|---------|------------|--------|
| Claude | `getSessionMessages()` 读 transcript JSONL | ✅ 离线，完整 |
| Codex | `thread/turns/list()` 读本地存储 | ✅ 离线，完整 |
| OpenCode | `session.messages()` HTTP REST | ✅ 离线，完整 |
| CodeBuddy | SDK session API | ✅ |
| ACP agents | `session/load`（取决于各 agent 实现质量） | ⚠️ 不可靠（Kimi/OpenCode ACP 有 bug） |

**两层恢复分离**：
- **历史查询**（getMessages，给用户看）→ 各 Runtime 原生 API，统一适配为 SDKMessage 格式
- **模型上下文恢复**（让 agent 继续工作）→ 各 Runtime 原生 resume/load 机制

### 2.6 RuntimeMessage 内部类型（非 Claude Runtime 使用）

```
ClaudeRuntime:  SDK query ──直通──► SDKMessage

CodexRuntime:   ThreadItem ──► RuntimeMessage ──► toSDKMessage() ──► SDKMessage
OpenCodeRuntime: Part ───────► RuntimeMessage ──► toSDKMessage() ──► SDKMessage
AcpRuntime:     SessionUpdate ► RuntimeMessage ──► toSDKMessage() ──► SDKMessage
```

`RuntimeMessage` 是 daemon 内部类型（~8 种成员），定义在 `src/runtime/types.ts`，仅非 Claude Runtime 使用。`toSDKMessage()` 函数集中在一处，所有非 Claude Runtime 共用。

---

## 3. 实施阶段

### Phase 0 — 抽象层 + ClaudeRuntime 重构

- **目标**：抽出 IRuntime 接口，将现有 Claude SDK 代码重构为 ClaudeRuntime，零功能变化
- **文件变更**：
  - 新增 `daemon/src/runtime/interface.ts` — IRuntime / IRuntimeSession 接口
  - 新增 `daemon/src/runtime/types.ts` — RuntimeMessage 内部类型
  - 新增 `daemon/src/runtime/claude/` — ClaudeRuntime + ClaudeRuntimeSession
  - 重构 `daemon/src/session/sdk-adapter.ts` → 合并到 ClaudeRuntime
  - 重构 `daemon/src/session/turn-executor.ts` → 合并到 ClaudeRuntime
  - 重构 `daemon/src/session/registry.ts` — `LongLivedSession` → `IRuntimeSession`
  - 重构 `daemon/src/services/session-lifecycle.ts` — `doOpen()` 使用 IRuntime
- **不改**：wire protocol、buffer、event-consumer、handlers、DB schema
- **验收**：全部现有测试通过 + 无行为变化

### Phase 1 — CodexRuntime

- **目标**：通过 `@openai/codex-sdk` 接入 Codex，基础对话能力可用
- **工作内容**：
  - 新增 `daemon/src/runtime/codex/` — CodexRuntime
  - 实现 Codex ThreadItem → RuntimeMessage → SDKMessage 转换
  - 实现 `session/getMessages` 通过 Codex `thread/turns/list`
  - 处理 Codex 特有 item（`file_change`、`reasoning` → RuntimeExt 扩展字段）
  - Mock 测试 + 端到端验证
- **新增依赖**：`@openai/codex-sdk`

### Phase 2 — OpenCodeRuntime

- **目标**：通过 `@opencode-ai/sdk` 接入 OpenCode，同时覆盖所有基于 OpenCode 的 fork
- **工作内容**：
  - 新增 `daemon/src/runtime/opencode/` — OpenCodeRuntime
  - 实现 OpenCode Part → RuntimeMessage → SDKMessage 转换
  - 实现 `session/getMessages` 通过 `session.messages()` REST API
  - 处理 OpenCode 特有 Part（`FilePart`、`PatchPart`、`SubtaskPart` → RuntimeExt）
  - Mock 测试 + 端到端验证
- **新增依赖**：`@opencode-ai/sdk`

### Phase 3 — CodeBuddyRuntime + AcpRuntime

- **目标**：接入 CodeBuddy（SDK 直连）+ 其余 13+ Agent（ACP 通用通道）
- **工作内容**：
  - 新增 `daemon/src/runtime/codebuddy/` — CodeBuddyRuntime
  - 新增 `daemon/src/runtime/acp/` — AcpRuntime
  - 实现 ACP SessionUpdate → RuntimeMessage → SDKMessage 转换
  - 实现 ACP 工具调用状态机（`tool_call_start` → `tool_call_end` 拼装）
  - 实现 `session/getMessages` 降级策略（session/load 不保证可用）
  - ACP 兼容性探测（接入新 agent 前跑）
  - Mock 测试 + Kimi/Gemini 端到端验证
- **新增依赖**：`@tencent-ai/agent-sdk`、`@agentclientprotocol/sdk`

### Phase 4 — RuntimeManager + Agent 配置 + 前端

- **目标**：完成多 Runtime 在 daemon 和前端中的配置化支持
- **工作内容**：
  - 实现 `RuntimeManager` — 注册和选择 Runtime
  - DB schema：`agents` 表增加 `runtime_type` 列
  - 泛化 `model_providers.env`（支持 ANTHROPIC_/OPENAI_/KIMI_ 等多 provider key）
  - `agent-options.ts` 拆分：Claude 专用 + 通用 option 构造
  - 前端：Agent 创建/编辑页增加 `runtime_type` 下拉选择
  - 前端消息渲染零改动（wire format 保持 SDKMessage）

---

## 4. 测试策略

### 4.1 分层测试

```
Layer 1: Schema 验证（零成本，CI 每次 PR）
  - 每个 Runtime 产出 SDKMessage 通过 Zod schema
  - 字段类型、必填字段完整性

Layer 2: 转换正确性（录制-回放，零成本）
  - 录制 Claude 10 个标准场景的 SDKMessage 流 → cassette
  - Codex/OpenCode/ACP Runtime 用相同 TaskEvent 输入
  - 验证产出 SDKMessage 结构匹配

Layer 3: 集成测试（低成本）
  - 每个 Runtime 跑 10 个标准化 prompt
  - 验证: prompt → 收到消息 → tool_use → tool_result → result
  - 差异对比（vs Claude 基线）

Layer 4: ACP 兼容性检测（接入前跑一次）
  - initialize → session/new → prompt → session/load
  - 输出兼容性报告（capabilities + bugs）
```

### 4.2 复用测试基础设施

```typescript
// tests/runtimes/test-harness.ts — 每个 Runtime 实现同一个 harness
interface RuntimeTestHarness {
  createSession(opts: TestSessionOptions): Promise<IRuntimeSession>
  sendPrompt(session: IRuntimeSession, prompt: string): Promise<void>
  collectMessages(session: IRuntimeSession): Promise<SDKMessage[]>
  validateSchema(messages: SDKMessage[]): SchemaValidationResult
  compareWithCassette(messages: SDKMessage[], cassette: string): DiffReport
}
```

### 4.3 关键原则

- 不断言 AI 回复内容，只断言**协议行为**（消息类型、流式事件顺序）
- 不追求所有 Agent 全测试覆盖 — Claude P0 全覆盖，ACP 通用流程（mock + 1 个真实 agent）
- 非确定性处理：结构正确 > 内容一致

---

## 5. 数据库变更

### Phase 4 需要

```sql
-- agents 表增加 runtime_type
ALTER TABLE agents ADD COLUMN runtime_type TEXT NOT NULL DEFAULT 'claude';
-- 值: 'claude' | 'codex' | 'opencode' | 'codebuddy' | 'acp'
```

`model_providers.env` 已是 JSON blob，无需改结构。新增 key 约定：
- Claude: `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_MODEL`
- Codex: `OPENAI_API_KEY` / `OPENAI_MODEL`
- OpenCode: `OPENCODE_API_KEY` / `OPENCODE_MODEL`
- CodeBuddy: `CODEBUDDY_API_KEY` / `CODEBUDDY_MODEL`
- ACP: 各 agent 专属 key（`KIMI_API_KEY` 等）

---

## 6. 前端变更

**消息渲染层**：**零改动**（wire format 保持 SDKMessage）

**唯一新增**：Agent 创建/编辑页增加 `runtime_type` 下拉选择，根据类型动态显示配置项。

---

## 7. 风险与缓解

| 风险 | 缓解 |
|------|------|
| Codex SDK / OpenCode SDK API 不稳定 | Mock 测试先行，E2E 验证后再大规模开发 |
| ACP session/load 不可靠（Kimi/OpenCode 有 bug） | 降级处理：前端显示"历史不可用"，不阻塞基础对话 |
| Claude Depth 能力在抽象中丢失 | 薄接口设计，Claude 深度能力走旁路扩展 |
| 多 Runtime 进程管理复杂度 | 复用现有 Clode SDK 子进程管理模式（KillMode=control-group） |
| 测试覆盖面不足 | 分层策略：Schema 全覆盖 + 核心 Runtime 集成测试 + 选择性 E2E |

---

## 8. 待确认

1. 5 种适配器（Claude + Codex + OpenCode + CodeBuddy + ACP）数量和优先级确认？
2. Qwen Code 是否单独走 SDK（6 适配器）还是合并进 AcpRuntime？
3. Phase 0 启动确认 — 薄接口 + ClaudeRuntime 1:1 透传重构？
