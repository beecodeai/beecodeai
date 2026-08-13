# Claude Agent SDK 文档索引

> 官方文档: https://code.claude.com/docs/en/agent-sdk/overview
> GitHub: https://github.com/anthropics/claude-agent-sdk-typescript

## 目录结构

```
claude-agent-sdk-typescript/
├── README.md                    # 项目 README
├── CHANGELOG.md                 # 发布历史 (30KB)
├── LICENSE.md                   # 许可
├── examples/                    # 示例代码
│   └── session-stores/          #   Session Store 示例 (postgres/redis/s3)
├── scripts/                     # 工具脚本
├── docs/                        # 📚 完整文档 (26 个 Markdown)
│   ├── typescript.md            #   TypeScript API 参考 (132K)
│   ├── agent-loop.md            #   Agent 循环机制
│   ├── hooks.md                 #   Hooks 系统
│   ├── mcp.md                   #   MCP 集成
│   ├── subagents.md             #   子 Agent
│   ├── sessions.md              #   会话管理
│   ├── permissions.md           #   权限控制
│   ├── user-input.md            #   用户输入/审批
│   ├── custom-tools.md          #   自定义工具
│   ├── structured-outputs.md    #   结构化输出
│   ├── streaming-output.md      #   流式输出
│   ├── streaming-vs-single-mode.md # 流式 vs 单次
│   ├── skills.md                #   Skills
│   ├── slash-commands.md        #   Slash 命令
│   ├── plugins.md               #   插件
│   ├── overview.md              #   总览
│   ├── quickstart.md            #   快速开始
│   ├── claude-code-features.md  #   Claude Code 特性
│   ├── modifying-system-prompts.md # 修改系统提示
│   ├── tool-search.md           #   工具搜索
│   ├── cost-tracking.md         #   成本追踪
│   ├── file-checkpointing.md    #   文件检查点
│   ├── hosting.md               #   部署托管
│   ├── secure-deployment.md     #   安全部署
│   ├── observability.md         #   可观测性
│   └── migration-guide.md       #   迁移指南
└── tmp/                         # NPM 包 (已安装)
    └── node_modules/@anthropic-ai/claude-agent-sdk/
        ├── sdk.d.ts             #   SDK 核心类型定义 (212K)
        ├── sdk-tools.d.ts       #   内置工具 Schema (116K)
        ├── bridge.d.ts          #   Bridge 传输层
        ├── assistant.d.ts       #   Assistant Worker
        └── browser-sdk.d.ts     #   浏览器 SDK
```

---

## 一、快速开始

### 安装

```bash
npm install @anthropic-ai/claude-agent-sdk
```

### 设置 API Key

```bash
export ANTHROPIC_API_KEY=your-api-key
```

### 最简单示例

```typescript
import { query } from "@anthropic-ai/claude-agent-sdk";

for await (const message of query({
  prompt: "What files are in this directory?",
  options: { allowedTools: ["Bash", "Glob"] }
})) {
  if ("result" in message) console.log(message.result);
}
```

---

## 二、核心 API

### `query()` — 主函数

```typescript
function query({
  prompt,
  options
}: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: Options;
}): Query;
```

### `Options` 关键字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `allowedTools` | `string[]` | 自动允许的工具列表 |
| `disallowedTools` | `string[]` | 禁止的工具列表 |
| `tools` | `string[]` | 可用工具集合 |
| `permissionMode` | `PermissionMode` | 权限模式: `"default"`, `"acceptEdits"`, `"dontAsk"`, `"bypassPermissions"`, `"plan"`, `"auto"` |
| `canUseTool` | `CanUseTool` | 自定义权限处理回调 |
| `cwd` | `string` | 工作目录，默认 `process.cwd()` |
| `systemPrompt` | `string` | 自定义系统提示 |
| `model` | `string` | 模型 (如 `"claude-sonnet-4-6"`) |
| `maxTurns` | `number` | 最大轮次 |
| `continue` | `boolean` | 继续最近会话 |
| `resume` | `string` | 恢复指定会话 (session ID) |
| `forkSession` | `boolean` | Fork 会话 |
| `mcpServers` | `Record<string, McpServerConfig>` | MCP 服务器配置 |
| `agents` | `Record<string, AgentDefinition>` | 自定义子 Agent |
| `hooks` | `Record<HookEvent, HookCallbackMatcher[]>` | Hook 回调 |
| `env` | `Record<string, string>` | 环境变量 |
| `abortController` | `AbortController` | 取消控制器 |
| `enableFileCheckpointing` | `boolean` | 启用文件检查点 |
| `settingSources` | `SettingSource[]` | 配置源 |
| `betas` | `SdkBeta[]` | Beta 功能 |

### `Query` 对象方法

```typescript
interface Query extends AsyncGenerator<SDKMessage, void> {
  interrupt(): Promise<void>;           // 中断当前执行
  setPermissionMode(mode): Promise<void>; // 动态切换权限模式
  setModel(model?: string): Promise<void>; // 动态切换模型
  setMaxThinkingTokens(tokens: number): Promise<void>;
  rewindFiles(spec): Promise<RewindFilesResult>; // 回滚文件
  supportedCommands(): string[];         // 支持的斜杠命令
  accountInfo(): AccountInfo;            // 账户信息
}
```

### 其他函数

```typescript
// 预热子进程
startup(params?: { options?: Options; initializeTimeoutMs?: number }): Promise<WarmQuery>

// 创建 MCP 工具
tool<Schema>(name: string, description: string, inputSchema: Schema, handler, extras?): SdkMcpToolDefinition

// 创建进程内 MCP 服务器
createSdkMcpServer({ name, version?, tools?, alwaysLoad? }): McpSdkServerConfigWithInstance

// 会话管理
listSessions({ dir?, limit?, includeWorktrees? }): Promise<SDKSessionInfo[]>
getSessionMessages(sessionId, { dir?, limit?, offset? }): Promise<SessionMessage[]>
getSessionInfo(sessionId, { dir? }): Promise<SDKSessionInfo | undefined>
renameSession(sessionId, title): Promise<void>
tagSession(sessionId, tag): Promise<void>
deleteSession(sessionId, { dir? }): Promise<void>
forkSession(sessionId, { upToMessageId?, title? }): Promise<ForkSessionResult>
```

---

## 三、消息类型 (`SDKMessage`)

```typescript
type SDKMessage =
  | SDKAssistantMessage      // type: "assistant" — Claude 的回复
  | SDKUserMessage           // type: "user" — 用户输入
  | SDKResultMessage         // type: "result" — 执行结果
  | SDKSystemMessage         // type: "system" — 系统事件
  | SDKPartialAssistantMessage  // type: "stream_event" — 流式增量
  | SDKCompactBoundaryMessage   // type: "system" — 压缩边界
  | SDKStatusMessage         // type: "status"
  | SDKHookResponseMessage   // type: "hook_response"
  | ...
```

### `SDKResultMessage` — 结果消息

```typescript
// subtype: "success"
{ type: "result", subtype: "success", result: string, session_id: string, usage: BetaUsage }

// subtype: "error_max_turns"
// subtype: "error_during_execution"
// subtype: "error_max_budget_usd"
```

### `SDKSystemMessage` — 系统消息 (部分)

| subtype | 说明 |
|---|---|
| `"init"` | 会话初始化 (含 `session_id`, `model`, `mcp_servers`) |
| `"compact_boundary"` | 上下文压缩 |
| `"status"` | 状态变更 |
| `"hook_progress"` | Hook 进度 |

---

## 四、权限系统

### 权限模式

| 模式 | 行为 |
|---|---|
| `"default"` | 标准模式，触发 `canUseTool` 回调 |
| `"acceptEdits"` | 自动批准文件编辑和常见文件系统命令 |
| `"dontAsk"` | 拒绝所有未在 `allowedTools` 中的操作 |
| `"bypassPermissions"` | 跳过所有权限检查 |
| `"plan"` | 只读模式，Claude 只分析不修改 |
| `"auto"` | 模型分类器自动决定批准/拒绝 |

### `canUseTool` 回调

```typescript
type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  options: {
    signal: AbortSignal;
    suggestions?: PermissionUpdate[];
    toolUseID: string;
    agentID?: string;
    title?: string;        // 权限提示文本
    displayName?: string;  // 短标签
    description?: string;  // 详细说明
  }
) => Promise<PermissionResult>;
```

---

## 五、Hooks 系统

### Hook 事件列表

| Hook 事件 | 触发时机 |
|---|---|
| `PreToolUse` | 工具调用前 (可阻止/修改) |
| `PostToolUse` | 工具执行后 |
| `PostToolUseFailure` | 工具执行失败 |
| `PostToolBatch` | 批量工具执行完成 |
| `UserPromptSubmit` | 用户提交提示 |
| `Stop` | Agent 执行停止 |
| `SubagentStart` | 子 Agent 启动 |
| `SubagentStop` | 子 Agent 完成 |
| `PreCompact` | 上下文压缩前 |
| `PermissionRequest` | 权限对话框显示前 |
| `SessionStart` | 会话初始化 |
| `SessionEnd` | 会话结束 |
| `Notification` | 状态通知 |

### HookCallback 返回值

```typescript
{
  continue?: boolean;           // 是否继续执行
  systemMessage?: string;       // 注入系统消息
  hookSpecificOutput?: {
    hookEventName: string;
    permissionDecision?: "allow" | "deny" | "ask" | "defer";
    permissionDecisionReason?: string;
    updatedInput?: Record<string, unknown>;
    additionalContext?: string;
    updatedToolOutput?: string;
  }
}
```

---

## 六、MCP 集成

### Transport 类型

```typescript
// stdio
{ command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env?: {} }

// HTTP
{ type: "http", url: "https://api.example.com/mcp", headers?: {} }

// SSE
{ type: "sse", url: "https://api.example.com/mcp/sse", headers?: {} }
```

### 工具命名

```
mcp__<server-name>__<tool-name>
```

### 示例

```typescript
options: {
  mcpServers: {
    playwright: { command: "npx", args: ["@playwright/mcp@latest"] }
  },
  allowedTools: ["mcp__playwright__*"]
}
```

---

## 七、Subagents

### AgentDefinition

```typescript
{
  description: string;         // 何时使用此 agent (必需)
  prompt: string;              // 系统提示 (必需)
  tools?: string[];            // 允许的工具
  disallowedTools?: string[];  // 禁止的工具
  model?: string;              // 模型 (sonnet/opus/haiku/inherit)
  skills?: string[];           // 预加载 skills
  memory?: 'user' | 'project' | 'local';
  mcpServers?: AgentMcpServerSpec[];
  maxTurns?: number;
  background?: boolean;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | number;
  permissionMode?: PermissionMode;
}
```

---

## 八、会话管理

| 场景 | 推荐方式 |
|---|---|
| 一次性任务 | 调用 `query()` |
| 同进程多轮对话 | `continue: true` |
| 跨进程恢复 | `resume: sessionId` |
| 探索替代方案 | `forkSession: true` + `resume` |
| 无状态/不留盘 | `persistSession: false` |

---

## 九、自定义工具 (`tool()`)

```typescript
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

const myTool = tool(
  "my_search",
  "Search my knowledge base",
  { query: z.string(), limit: z.number().optional() },
  async ({ query, limit }) => {
    return { content: [{ type: "text", text: `Results for: ${query}` }] };
  },
  { annotations: { readOnlyHint: true } }
);
```

---

## 十、Bridge / Assistant (Alpha)

用于远程控制和助手模式的低级 API:

```typescript
// Bridge: 连接到 claude.ai 的远程控制通道
import { attachBridgeSession, fetchRemoteCredentials } from "@anthropic-ai/claude-agent-sdk/bridge";

// Assistant Worker: 运行单会话 assistant worker
import { runAssistantWorker } from "@anthropic-ai/claude-agent-sdk/assistant";

// 上游 Claude Agent SDK 浏览器传输示例（非 Daemon 产品协议）
import { query } from "@anthropic-ai/claude-agent-sdk/browser";
```

---

## 十一、示例代码

GitHub 仓库 examples 目录包含:

- `examples/session-stores/postgres/` — PostgreSQL Session Store 实现
- `examples/session-stores/redis/` — Redis Session Store 实现
- `examples/session-stores/s3/` — S3 Session Store 实现
- `examples/session-stores/shared/` — 共享类型和测试工具

---

## 相关链接

| 资源 | URL |
|---|---|
| 官方文档 | https://code.claude.com/docs/en/agent-sdk/overview |
| 文档索引 | https://code.claude.com/docs/llms.txt |
| GitHub 仓库 | https://github.com/anthropics/claude-agent-sdk-typescript |
| NPM 包 | https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk |
| Demo 仓库 | https://github.com/anthropics/claude-agent-sdk-demos |
| 迁移指南 | https://code.claude.com/docs/en/agent-sdk/migration-guide |
| Discord 社区 | https://anthropic.com/discord |
