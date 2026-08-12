# 多 Runtime 支持规划

- **版本**：v1.0
- **日期**：2026-06-27
- **状态**：⚠️ 历史文档 — 已废弃，不再更新。当前实现见 PR #262 (per-session SQLite message store)。

---

**⚠️ 本文件中的 History 架构（`getSessionMessages + injectSubagentMessages`、`history.ts`、`getAfterSeq`）已被 per-session SQLite store 替代。当前架构以 store 为唯一事实源，history 与 realtime 同源。详见 `src/session/message-store/`。**

---

## 1. 背景与目标

### 1.1 现状

beecodeai-daemon 目前深度绑定 `@anthropic-ai/claude-agent-sdk`，所有 session 生命周期管理、消息流、历史查询均直接调用 Claude Agent SDK。

### 1.2 目标

支持多种 AI coding agent runtime，让用户可以在 beecodeai 中使用不同厂商的 agent（Claude Code、Codex、OpenCode 及其生态、Gemini CLI、Goose 等）。

### 1.3 核心设计原则

1. **Claude Agent 是事实标准**：内部消息格式以 Claude SDKMessage 为基底，Claude 特有能力（子 agent、thinking、hooks、MCP 管理）完整保留，不因多 runtime 而降级
2. **ACP 是协议标准**：没有专用 SDK 的 runtime 通过 ACP 协议接入
3. **各 runtime 历史各自管**：不在 daemon 自建 message store，各 runtime 用自己的历史查询 API（离线读取）
4. **模型恢复各自实现**：Claude transcript resume / Codex resumeThread / ACP session/resume，不强制统一
5. **接口薄**：公共接口只管生命周期和消息流，runtime 特有能力通过扩展接口暴露
6. **前端基础渲染零改动**：wire 协议保持 SDKMessage 格式；Codex/ACP 特色能力用 `RuntimeExt` 扩展字段，前端增量识别

---

## 2. Runtime 清单与接入方式

### 2.1 优先级规划

| 阶段 | Runtime | 接入方式 | SDK/协议 |
|------|---------|---------|----------|
| Phase 1（P0） | Claude Code | 专用 SDK | `@anthropic-ai/claude-agent-sdk` |
| Phase 2（P0） | Codex | 专用 SDK | `@openai/codex-sdk` |
| Phase 3（P1） | OpenCode | 专用 SDK | `@opencode-ai/sdk` |
| Phase 4（P1） | Gemini CLI | ACP 协议 | `@agentclientprotocol/sdk` |
| Phase 4（P1） | Goose | ACP 协议 | `@agentclientprotocol/sdk` |
| Phase 4（P1） | GitHub Copilot CLI | ACP 协议 | `@agentclientprotocol/sdk` |
| Phase 4（P1） | GLM Agent（智谱）| ACP 协议 | `@agentclientprotocol/sdk` |
| Phase 4（P1） | Kimi CLI | ACP 协议 | `@agentclientprotocol/sdk` |
| Phase 4（P1） | CodeBuddy | 专用 SDK | `@tencent-ai/agent-sdk` |
| Phase 4（P1） | Qwen Code | 专用 SDK | Qwen Code TypeScript SDK |
| 待定（P2） | Amp | 专用 SDK | `@ampcode/sdk` |
| 待定（P2） | Trae Agent | 专用 SDK | Python SDK（需 bridge）|

### 2.2 OpenCode 生态说明

OpenCode（`@opencode-ai/sdk`）接入后，通过其插件机制可间接覆盖：
- Kimi on OpenCode（`opencode-kimi-full`）
- DeepSeek on OpenCode（`opencode-deepseek`）
- 其他 460+ OpenCode fork（共用同一套 HTTP API）

---

## 3. 接口设计

### 3.1 IRuntimeSession — 薄公共接口

所有 runtime 实现的公共接口，只管生命周期和消息流：

```typescript
/**
 * 单个 session 的 runtime 抽象接口。
 *
 * 设计原则：
 * - 薄接口：只封装最大公约数能力（生命周期 + 消息流）
 * - Claude 深度能力（子 agent / thinking / MCP / hooks）通过 ClaudeRuntime
 *   专用扩展接口暴露，不进此接口
 * - Codex / OpenCode / ACP 的特色能力同理
 */
export interface IRuntimeSession {
  /** 发送 prompt，开始一个新 turn */
  prompt(message: string, opts?: PromptOptions): Promise<void>

  /** 订阅实时消息流（SDKMessage 格式） */
  messages(): AsyncIterable<SDKMessage>

  /** 中断当前 turn */
  interrupt(): Promise<void>

  /** 关闭 session，释放资源 */
  close(): Promise<void>

  /** 当前 session 的 runtime 类型 */
  readonly runtimeType: RuntimeType

  /** runtime 特有能力声明（调用方先 hasCapability 再访问扩展接口）*/
  hasCapability(cap: RuntimeCapability): boolean
}

export type RuntimeType = 'claude' | 'codex' | 'opencode' | 'acp'

export type RuntimeCapability =
  | 'subagent'          // Claude 子 agent（parent_tool_use_id）
  | 'thinking'          // 结构化 thinking block
  | 'mcp-management'    // 运行时 MCP 服务器管理
  | 'hooks'             // 工具调用前后 hooks
  | 'rewind'            // 文件回滚
  | 'plan'              // 执行计划展示（ACP plan_update）
  | 'file-change'       // 文件变更展示（Codex file_change）
```

### 3.2 IRuntimeManager — 会话工厂与历史查询

```typescript
/**
 * Runtime 管理器：创建/恢复 session + 历史查询
 */
export interface IRuntimeManager {
  /**
   * 创建新 session 或恢复已有 session。
   * 内部通过 runtimeType 路由到对应的 Runtime 实现。
   */
  openSession(opts: OpenSessionOptions): Promise<IRuntimeSession>

  /**
   * 查询消息历史（给用户看的历史，不依赖 agent 进程运行）。
   *
   * 策略：
   * - Claude：调用 SDK getSessionMessages() 读 transcript 文件
   * - Codex：调用 app-server thread/turns/list API
   * - OpenCode：调用 SDK session.messages() REST API
   * - ACP agent：依赖 session/load 回放（optional，不支持则返回空）
   */
  getMessages(sessionId: string, opts?: GetMessagesOptions): Promise<unknown[]>
}

export interface OpenSessionOptions {
  sessionId: string
  workdir: string
  runtimeType: RuntimeType
  /** 是否 resume 已有 session（各 runtime 自己实现 resume 逻辑）*/
  resume?: boolean
  /** runtime 特有配置（API key、model、approval policy 等）*/
  runtimeConfig: RuntimeConfig
}
```

### 3.3 消息格式：SDKMessage 基底 + RuntimeExt 扩展

**基础消息**（所有 runtime 统一，前端现有渲染零改动）：

```typescript
// Claude SDK 原生格式，不变
type SDKMessage = SDKPartialAssistantMessage | SDKAssistantMessage | SDKResultMessage | ...
```

**扩展字段**（Codex / ACP 特色能力，前端 Phase 4 增量识别）：

```typescript
// 附加在 SDKMessage 上的扩展字段
interface RuntimeExtField {
  _runtimeExt?: {
    type: RuntimeExtType
    runtimeKind: 'codex' | 'acp' | 'opencode'
    data: unknown  // 各 runtime 特有的结构化数据
  }
}

type RuntimeExtType =
  | 'file_change'   // Codex：文件修改（path + diff）
  | 'reasoning'     // Codex：reasoning item
  | 'plan_update'   // ACP：执行计划
  | 'usage'         // ACP：token 用量
  | 'patch'         // OpenCode：PatchPart（代码 diff）
  | 'subtask'       // OpenCode：SubtaskPart（子任务）
```

### 3.4 DB Schema 变更

```sql
-- 新增 runtime_type 字段（区分不同 runtime）
ALTER TABLE agents ADD COLUMN runtime_type TEXT NOT NULL DEFAULT 'claude';

-- runtime_config：存储各 runtime 的特有配置（model、API key env、approval policy 等）
-- 利用现有的 model_providers.env JSON blob，按 runtime_type 区分 key 命名约定：
-- claude:  ANTHROPIC_AUTH_TOKEN, ANTHROPIC_MODEL, ANTHROPIC_BASE_URL
-- codex:   OPENAI_API_KEY, CODEX_MODEL, CODEX_APPROVAL_POLICY
-- opencode: OPENCODE_PROVIDER, OPENCODE_MODEL, OPENCODE_API_KEY
-- acp:     ACP_AGENT_CMD（agent 可执行命令）, ACP_AGENT_ARGS
```

---

## 4. 各 Runtime 技术规格

### 4.1 ClaudeRuntime（Phase 1 — 当前重构）

**目标**：将现有 Claude SDK 集成封装进 `ClaudeRuntime`，对外实现 `IRuntimeSession` 接口，内部行为与现在完全一致（零功能变化）。

**关键实现细节**：

- `prompt()`：调用现有 `registry.sendPrompt()` → SDK `query()`
- `messages()`：包装现有 `SessionStreamBuffer.broadcast()` 返回的事件流
- `interrupt()`：调用现有 `registry.interrupt()`
- `close()`：调用现有 `registry.closeSession()`
- `getMessages()`：调用现有 `per-session SQLite store`

**扩展接口**（ClaudeRuntime 专有，IRuntimeSession 之外）：

```typescript
interface IClaudeRuntimeSession extends IRuntimeSession {
  setMcpServers(servers: McpServerConfig[]): Promise<void>
  reconnectMcpServer(serverId: string): Promise<void>
  reloadPlugins(): Promise<void>
  rewindFiles(): Promise<RewindResult>
  applyFlagSettings(flags: FlagSettings): Promise<void>
  getContextUsage(): Promise<ContextUsage>
  listSubagents(): Promise<string[]>
  getSubagentMessages(agentId: string): Promise<SessionMessage[]>
}
```

**文件结构**：

```
daemon/src/
  runtime/
    interface.ts          # IRuntimeSession, IRuntimeManager 接口定义
    types.ts              # RuntimeType, RuntimeCapability, RuntimeConfig 等类型
    manager.ts            # RuntimeManager 实现（路由到各 Runtime）
    claude/
      index.ts            # ClaudeRuntime 实现
      session.ts          # ClaudeRuntimeSession（包装现有 registry + buffer 逻辑）
                # getMessages 实现（getSessionMessages + injectSubagentMessages）
      options.ts          # buildAgentSdkOptions（从现有 agent-options.ts 迁移）
```

**与现有代码的关系**：

- `daemon/src/session/registry.ts`：保留，ClaudeRuntime 内部使用
- `daemon/src/session/stream-buffer.ts`：保留，ClaudeRuntime 内部使用
- `daemon/src/services/agent-options.ts`：移入 `runtime/claude/options.ts`
- `daemon/src/services/session-lifecycle.ts`：逻辑迁移入 ClaudeRuntime
- `daemon/src/handlers/session.ts`：`getMessages` handler 改为调用 `IRuntimeManager.getMessages()`

### 4.2 CodexRuntime（Phase 2）

**接入方式**：`@openai/codex-sdk` + `codex app-server`（JSON-RPC over stdio 或 HTTP）

**生命周期**：
1. daemon spawn `codex` 进程并启动 app-server
2. 通过 `codex.newThread({ cwd, model, approvalPolicy })` 创建 thread
3. resume：`codex.resumeThread(threadId)`

**消息流**：
- Codex app-server 推送 SSE 事件（`thread/subscribe`）
- daemon 接收事件，转换为 SDKMessage 格式写入 SessionStreamBuffer
- 特色 items（`file_change`、`reasoning`）→ `_runtimeExt` 扩展字段保留

**历史查询**：
- `thread/turns/list(threadId, { itemsView: 'full' })` — 纯 REST，离线可用
- 将 Codex Thread/Item 转换为 SDKMessage 兼容格式返回

**DB 存储**：
- `sessions` 表新增：`codex_thread_id TEXT`（关联 Codex thread）

**消息映射**：

| Codex Item | SDKMessage 映射 |
|-----------|----------------|
| `agent_message` | `SDKAssistantMessage` (text) |
| `reasoning` | `SDKPartialAssistantMessage` (thinking_delta) |
| `command_execution` | `tool_use(Bash)` + `tool_result` |
| `file_change` | `_runtimeExt.type='file_change'` |
| `turn.usage` | `SDKResultMessage.usage` |

### 4.3 OpenCodeRuntime（Phase 3）

**接入方式**：`@opencode-ai/sdk`（HTTP REST + SSE）

**生命周期**：
1. daemon spawn `opencode serve --port <port>` 进程（或复用已有实例）
2. 通过 `client.session.create({ directory: workdir })` 创建 session
3. resume：直接用 sessionId 调 `client.session.prompt()`（OpenCode 自动维护历史）

**消息流**：
- 订阅 `client.event.subscribe()` SSE 流
- `EventMessagePartDelta` → SDKPartialAssistantMessage
- `EventPermissionAsked` → 权限请求（daemon 处理）
- `EventFileEdited` / `EventTodoUpdated` → `_runtimeExt` 扩展字段

**历史查询**：
- `client.session.messages({ path: { id: sessionId } })` — 纯 HTTP REST，离线可用
- Part 类型映射：TextPart → text，ToolPart → tool_use/result，SubtaskPart → 类 Claude 子 agent

**DB 存储**：
- `sessions` 表新增：`opencode_session_id TEXT`，`opencode_port INTEGER`

**消息映射**：

| OpenCode Part | SDKMessage 映射 |
|--------------|----------------|
| `TextPart` | `SDKPartialAssistantMessage` (text) |
| `ReasoningPart` | `SDKPartialAssistantMessage` (thinking_delta) |
| `ToolPart` | `tool_use` + `tool_result` |
| `SubtaskPart` | `tool_use(Agent)` 风格（`_runtimeExt` 补全结构）|
| `PatchPart` | `_runtimeExt.type='patch'` |
| `FilePart` | `_runtimeExt.type='file_change'` |

### 4.4 AcpRuntime（Phase 4）

**接入方式**：`@agentclientprotocol/sdk`（JSON-RPC over stdio）

**适用范围**：Gemini CLI、Goose、GitHub Copilot CLI、GLM Agent、Kimi CLI 等

**生命周期**：
1. daemon spawn agent 进程（如 `gemini --acp`，`goose --acp`）
2. 用 `ClientSideConnection.initialize()` 握手，确认 capabilities
3. `session/new` 创建，或 `session/resume`（有 `session.resume` capability 时）
4. 历史查询：`session/load` 回放（有 `loadSession` capability 时），否则降级返回空

**消息流**：
- 实现 ACP `Client.sessionUpdate()` 接收事件
- 各 `sessionUpdate` 类型映射到 SDKMessage
- `plan_update` → `_runtimeExt.type='plan_update'`

**历史查询**：
- 依赖 agent 的 `loadSession` capability
- 如果 agent 不支持或实现有 bug → 返回空数组，前端显示"历史不可用"
- 这是 ACP 的已知局限（Kimi/OpenCode ACP 历史回放目前有 bug）

**消息映射**：

| ACP SessionUpdate | SDKMessage 映射 |
|-----------------|----------------|
| `agent_message_chunk` | `SDKPartialAssistantMessage` (text_delta) |
| `agent_thought_chunk` | `SDKPartialAssistantMessage` (thinking_delta) |
| `tool_call_update(pending)` | `tool_use` content block（需状态机拼装）|
| `tool_call_update(completed)` | `tool_result` content block |
| `plan_update` | `_runtimeExt.type='plan_update'` |
| `state_update(idle)` | `SDKResultMessage` |

**工具调用状态机**（ACP 工具调用是状态式的，需要拼装）：

```
tool_call_update(pending, rawInput)
  → 缓存 toolCallId → toolUseId 映射 + rawInput
  → 等 completed 后一起产出 tool_use block

tool_call_update(completed, content)
  → 查缓存 → 产出 tool_use block + tool_result block
```

---

## 5. 前端改动范围

### Phase 1-3（基础部分，零改动）

- 消息渲染层（`chat-bubble.tsx`、`assistant-handler.ts` 等）：**不改**
- Session 详情页、Task 页面：**不改**
- Wire protocol：**不改**（SDKMessage 格式保持）

### Phase 1（Agent 配置页，少量新增）

新增 `runtime_type` 选择器，根据 runtime type 动态展示配置项：

```
Agent 配置表单
  ├── [现有字段保持不变]
  ├── Runtime 类型 ▼ [Claude Code / Codex / OpenCode / ACP Agent]
  └── 根据 runtime type 显示对应配置：
      claude:   Provider 选择（现有逻辑）
      codex:    OPENAI_API_KEY + Model + Approval Policy
      opencode: Provider + Port（可选）
      acp:      Agent Command + Args + Env
```

### Phase 4（特色能力，增量展示）

前端增量识别 `_runtimeExt` 扩展字段，渲染特色 UI：

- `file_change`：文件变更列表（路径 + diff 高亮）
- `plan_update`：执行计划列表（items + status）
- `patch`：代码 diff 展示

**Claude 用户完全不受此影响**（ClaudeRuntime 不发 `_runtimeExt`）。

---

## 6. 测试策略

### 6.1 测试分层

**Layer 1 — 协议契约测试（CI 必跑，不依赖真实 agent）**

```
daemon/src/runtime/
  __tests__/
    claude-runtime.test.ts      # 验证 ClaudeRuntime 实现 IRuntimeSession 接口
    codex-runtime.test.ts       # 用 MockCodexAppServer 测试 CodexRuntime
    opencode-runtime.test.ts    # 用 MockOpencodeServer 测试 OpenCodeRuntime
    acp-runtime.test.ts         # 用 MockAcpAgent 测试 AcpRuntime（工具调用状态机等）
    message-mapper.test.ts      # 各 runtime → SDKMessage 的转换逻辑单元测试
```

**Layer 2 — 兼容性检测工具（接入新 ACP agent 前运行）**

开发 `scripts/check-acp-compat.ts`，对目标 ACP agent 自动检测：
- `initialize` → capabilities 声明
- `session/new` → `session/prompt` 基础对话
- `session/list` → 会话列表
- `session/load` → 历史回放（检测是否正确实现）

输出兼容性报告，明确该 agent 支持哪些 capabilities。

**Layer 3 — 集成测试（每个 runtime 一组 smoke test）**

- Claude：现有集成测试全部通过（Phase 1 重构后的验证门槛）
- Codex：基础对话 + thread/turns/list 历史读取
- OpenCode：基础对话 + session.messages() 历史读取

**测试原则**：
- 不断言 AI 输出内容，只断言协议行为（消息类型、事件顺序、终态）
- 80% 测试在 daemon 内部（mock-based），不随 agent 版本变化而失效

### 6.2 Phase 1 的验收标准

ClaudeRuntime 重构完成的验收条件：
1. 所有现有集成测试通过（无功能回归）
2. `IRuntimeSession` 接口实现完整
3. ClaudeRuntime 专有扩展接口（子 agent、MCP 管理等）可正常调用
4. 消息历史查询返回结果与重构前一致

---

## 7. 分阶段实施计划

### Phase 1 — 接口抽象 + ClaudeRuntime（当前 Claude 功能零变化）

**目标**：建立 `IRuntimeSession` 接口，将现有 Claude SDK 集成封装为 `ClaudeRuntime`，不改变任何对外行为。

**范围**：
- 新建 `daemon/src/runtime/` 目录结构
- 定义 `IRuntimeSession`、`IRuntimeManager` 接口
- 实现 `ClaudeRuntime`（1:1 包装现有逻辑，零功能变化）
- `RuntimeManager` 路由层（仅 claude 类型可用）
- `handlers/session.ts` 改为通过 `IRuntimeManager` 调用（解耦）
- DB 迁移：`agents` 表加 `runtime_type` 字段（默认 `claude`）
- Agent 配置页加 `runtime_type` 选择器（暂时只有 `claude` 可选）

**不涉及**：Codex / OpenCode / ACP 任何代码

**验收**：所有现有集成测试通过，无功能回归

### Phase 2 — CodexRuntime

**目标**：接入 Codex（`@openai/codex-sdk`），用户可以创建 Codex-powered Agent。

**范围**：
- 实现 `CodexRuntime`（`runtime/codex/`）
- Codex Thread → SDKMessage 转换层
- `sessions` 表加 `codex_thread_id` 字段
- Agent 配置页支持 `codex` runtime type（OPENAI_API_KEY 等配置项）
- 集成测试：基础对话 + 历史查询

### Phase 3 — OpenCodeRuntime

**目标**：接入 OpenCode（`@opencode-ai/sdk`），覆盖 OpenCode + 460+ fork 生态。

**范围**：
- 实现 `OpenCodeRuntime`（`runtime/opencode/`）
- OpenCode Part → SDKMessage 转换层
- OpenCode server 进程管理（spawn `opencode serve`）
- `sessions` 表加 `opencode_session_id`、`opencode_port` 字段
- Agent 配置页支持 `opencode` runtime type
- 集成测试：基础对话 + session.messages() 历史查询

### Phase 4 — AcpRuntime + 其余专用 SDK

**目标**：通过 ACP 通道接入 Gemini CLI、Goose、GitHub Copilot CLI 等；通过专用 SDK 接入 CodeBuddy、Qwen Code。

**范围**：
- 实现 `AcpRuntime`（`runtime/acp/`）+ 工具调用状态机
- ACP session/update → SDKMessage 转换层
- ACP 兼容性检测工具（`scripts/check-acp-compat.ts`）
- 实现 `CodeBuddyRuntime`（`runtime/codebuddy/`）
- 实现 `QwenCodeRuntime`（`runtime/qwen/`）
- 前端 `_runtimeExt` 扩展字段渲染（`file_change`、`plan_update`、`patch`）
- Agent 配置页支持所有 runtime type

---

## 8. 关键风险与缓解策略

| 风险 | 影响 | 缓解策略 |
|------|------|---------|
| Phase 1 重构引入回归 | 高（Claude 是主 runtime）| 现有集成测试作为验收门槛；不改变对外行为，只封装 |
| ACP agent 历史回放实现质量差 | 中（Kimi/OpenCode ACP 已知 bug）| 历史查询 optional，不支持则降级；优先走专用 SDK |
| Codex SDK 版本变化 | 中 | 锁定版本，设单独 CodexRuntime 适配层 |
| OpenCode fork 的 API 兼容性 | 低（HTTP REST 相对稳定）| smoke test 每个 fork；API 版本协商 |
| 多 runtime 并发测试复杂度 | 中 | Layer 1 mock-based 测试为主；减少真实 agent 依赖 |

---

## 9. 文件结构（完整）

```
daemon/
  src/
    runtime/                          # 新增
      interface.ts                    # IRuntimeSession, IRuntimeManager 接口
      types.ts                        # 公共类型（RuntimeType, RuntimeCapability, RuntimeConfig）
      manager.ts                      # RuntimeManager（路由到各 Runtime）
      claude/
        index.ts                      # ClaudeRuntime 实现
        session.ts                    # ClaudeRuntimeSession
                            # getMessages（transcript + subagent inject）
        options.ts                    # buildAgentSdkOptions（从 services/ 迁移）
      codex/                          # Phase 2
        index.ts
        session.ts
        
        message-mapper.ts             # Codex Item → SDKMessage
      opencode/                       # Phase 3
        index.ts
        session.ts
        
        message-mapper.ts             # OpenCode Part → SDKMessage
      acp/                            # Phase 4
        index.ts
        session.ts
        tool-call-state-machine.ts    # ACP 工具调用状态机
        message-mapper.ts             # ACP SessionUpdate → SDKMessage
      codebuddy/                      # Phase 4
        index.ts
      qwen/                           # Phase 4
        index.ts
    db/
      schema.ts                       # 新增 runtime_type, codex_thread_id, opencode_session_id
      migrations/                     # Phase 1 migration: agents.runtime_type
    handlers/
      session.ts                      # 改为通过 IRuntimeManager 调用（解耦）
    scripts/                          # Phase 4
      check-acp-compat.ts             # ACP 兼容性检测工具
  __tests__/
    runtime/
      claude-runtime.test.ts
      codex-runtime.test.ts
      opencode-runtime.test.ts
      acp-runtime.test.ts
      message-mapper.test.ts
```
