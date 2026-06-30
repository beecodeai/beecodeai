/**
 * ClaudeRuntimeSession — IRuntimeSession 的 Claude SDK 实现
 *
 * 包装 SDK 的 query()，实现拉模型接口。
 * 输入通过构造时的 input 流注入（SDK 内部懒拉取 = 天然背压）。
 * Claude 深度能力（setModel/setMcpServers 等）通过 instanceof 下转型访问。
 */

import type {
  Options,
  PermissionMode,
  Query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession } from '../interface'

/** ClaudeRuntimeSession 初始化参数 */
export interface ClaudeSessionInit {
  sessionId: string
  options: Options
  input: AsyncIterable<SDKUserMessage>
}

export class ClaudeRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly query: Query
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined

  constructor(init: ClaudeSessionInit) {
    this.sessionId = init.sessionId
    this.query = sdkQuery({
      prompt: init.input,
      options: init.options,
    })
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  // ─── IRuntimeSession 方法 ──────────────────────────────────────

  async *messages(): AsyncGenerator<SDKMessage> {
    try {
      for await (const msg of this.query) {
        const m = msg as { type: string }
        // result 消息到达 → turn 结束（先更新状态再 yield，避免 yield 挂起期间的竞态）
        if (m.type === 'result') {
          if (this._status === 'turn-running') {
            this._status = 'idle'
          }
          this._lastTurnAt = undefined
        } else if (this._status === 'idle') {
          // 非 result 消息且当前 idle → turn 开始（对齐 CodexRuntimeSession:78）
          this._status = 'turn-running'
          this._lastTurnAt = Date.now()
        }
        yield msg
      }
    } finally {
      // stream 结束
    }
  }

  /** 启动后台消费循环（output 侧已由调用方通过 messages() 消费） */
  start(): void {
    // 不创建独立的 consumer 循环；output 由 messages() 拉取
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    try {
      await this.query.interrupt()
    } catch {
      // SDK 端 interrupt 抛错时忽略
    }
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
  }

  markTurnStart(): void {
    if (this._status === 'dead' || this._status === 'closing') return
    this._status = 'turn-running'
    this._lastTurnAt = Date.now()
  }

  // ─── Claude 深度能力（通过 instanceof 下转型访问）────────────────

  setModel(model?: string): Promise<void> {
    return this.query.setModel(model)
  }
  setPermissionMode(mode: PermissionMode): Promise<void> {
    return this.query.setPermissionMode(mode)
  }
  setMaxThinkingTokens(n: number | null): Promise<void> {
    return this.query.setMaxThinkingTokens(n)
  }
  initializationResult(): ReturnType<Query['initializationResult']> {
    return this.query.initializationResult()
  }
  supportedCommands(): ReturnType<Query['supportedCommands']> {
    return this.query.supportedCommands()
  }
  supportedModels(): ReturnType<Query['supportedModels']> {
    return this.query.supportedModels()
  }
  supportedAgents(): ReturnType<Query['supportedAgents']> {
    return this.query.supportedAgents()
  }
  mcpServerStatus(): ReturnType<Query['mcpServerStatus']> {
    return this.query.mcpServerStatus()
  }
  getContextUsage(): ReturnType<Query['getContextUsage']> {
    return this.query.getContextUsage()
  }
  reloadPlugins(): ReturnType<Query['reloadPlugins']> {
    return this.query.reloadPlugins()
  }
  accountInfo(): ReturnType<Query['accountInfo']> {
    return this.query.accountInfo()
  }
  seedReadState(path: string, mtime: number): Promise<void> {
    return this.query.seedReadState(path, mtime)
  }
  reconnectMcpServer(name: string): Promise<void> {
    return this.query.reconnectMcpServer(name)
  }
  toggleMcpServer(name: string, enabled: boolean): Promise<void> {
    return this.query.toggleMcpServer(name, enabled)
  }
  setMcpServers(
    servers: Parameters<Query['setMcpServers']>[0],
  ): ReturnType<Query['setMcpServers']> {
    return this.query.setMcpServers(servers)
  }
  stopTask(taskId: string): Promise<void> {
    return this.query.stopTask(taskId)
  }
  backgroundTasks(toolUseId?: string): Promise<boolean> {
    return this.query.backgroundTasks(toolUseId)
  }
  readFile(
    path: string,
    options?: Parameters<Query['readFile']>[1],
  ): ReturnType<Query['readFile']> {
    return this.query.readFile(path, options)
  }
  rewindFiles(
    userMessageId: string,
    options?: Parameters<Query['rewindFiles']>[1],
  ): ReturnType<Query['rewindFiles']> {
    return this.query.rewindFiles(userMessageId, options)
  }
  applyFlagSettings(settings: Parameters<Query['applyFlagSettings']>[0]): Promise<void> {
    return this.query.applyFlagSettings(settings)
  }
}
