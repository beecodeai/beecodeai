/**
 * LongLivedSession — SDK Query 长生命周期容器
 *
 * 设计核心：一个 sessionId ↔ 一个 SDK 子进程 ↔ 多 turn。
 *
 * prompt 是外部传入的 AsyncIterable<SDKUserMessage>（由 registry 从
 * TurnQueue<TaskEvent> + consumeEvents 包装生成）。SDK 通过 for-await
 * 逐条消费，保持 query 长存活，control 通道始终可用。
 *
 * 状态机：idle ⇄ turn-running → idle，close → closing，consumer 抛错 → dead。
 */

import type {
  Options,
  PermissionMode,
  Query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import { query as sdkQueryDefault } from '@anthropic-ai/claude-agent-sdk'

export type SessionStatus = 'idle' | 'turn-running' | 'closing' | 'dead'

export interface SessionEvents {
  /** 单条 SDK 消息到达（不区分 turn 边界，由调用方根据消息类型判别） */
  onMessage: (msg: SDKMessage) => void
  /** turn 结束（收到 SDKResultMessage 后） */
  onTurnEnd: (info: { status: 'completed' | 'turn-error' }) => void
  /** SDK 子进程异常退出 / for-await 抛出，session 不可用 */
  onDead: (err: unknown) => void
}

interface QueryFactoryArgs {
  prompt: AsyncIterable<SDKUserMessage>
  options: Options
}

export type QueryFactory = (args: QueryFactoryArgs) => Query

interface LongLivedSessionInit {
  sessionId: string
  options: Options
  /** 外部传入的 prompt 流（registry 从 TurnQueue + consumeEvents 生成） */
  prompt: AsyncIterable<SDKUserMessage>
  events?: Partial<SessionEvents>
  /** 可注入工厂（测试用）；默认使用 SDK 真实 query() */
  queryFactory?: QueryFactory
}

export class LongLivedSession {
  readonly sessionId: string
  private readonly query: Query
  private readonly events: Partial<SessionEvents>
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private consumerDone: Promise<void> | null = null

  constructor(init: LongLivedSessionInit) {
    this.sessionId = init.sessionId
    this.events = init.events ?? {}
    const factory = init.queryFactory ?? sdkQueryDefault
    this.query = factory({
      prompt: init.prompt,
      options: init.options,
    })
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  /** 启动后台 for-await 消费循环。必须在 session 注册到 registry 后调用一次。 */
  start(): void {
    if (this.consumerDone) return
    this.consumerDone = this.runConsumer()
  }

  private async runConsumer(): Promise<void> {
    try {
      for await (const msg of this.query) {
        this.events.onMessage?.(msg)

        // turn 终态判断：只在 result 消息到达时（turn 真正结束）触发 onTurnEnd
        // 涵盖两种错误情况：
        //  1. API 错误（如 402 billing_error）：subtype='success' + is_error=true
        //     SDK 会先发 assistant(isApiErrorMessage=true)，再发此 result
        //  2. 执行错误：subtype='error_during_execution'/'error_max_turns'/... + is_error=true
        const m = msg as unknown as {
          type: string
          subtype?: string
          is_error?: boolean
        }
        if (m.type === 'result') {
          const isError = m.is_error === true || m.subtype !== 'success'
          const status = isError ? 'turn-error' : 'completed'
          if (this._status === 'turn-running') {
            this._status = 'idle'
          }
          this._lastTurnAt = undefined
          this.events.onTurnEnd?.({ status })
        }
      }
      // stream 自然结束（外部 prompt 流关闭 → SDK 退出）
    } catch (err) {
      this._status = 'dead'
      const errMsg = err instanceof Error ? err.message : String(err)
      console.error(`[sdk-adapter] session ${this.sessionId} consumer died: ${errMsg}`)
      if (err instanceof Error && err.stack) {
        console.error(err.stack)
      } else {
        console.error('[sdk-adapter] non-Error throw:', err)
      }
      this.events.onDead?.(err)
    }
  }

  /**
   * 标记当前 turn 开始（registry 在 consumeEvents yield 前调用）。
   *
   * 注意：prompt 流由 registry 管理（TurnQueue + consumeEvents），
   * LongLivedSession 不再直接操作 prompt 队列。
   */
  markTurnStart(): void {
    if (this._status === 'dead' || this._status === 'closing') return
    this._status = 'turn-running'
    this._lastTurnAt = Date.now()
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    try {
      await this.query.interrupt()
    } catch {
      // SDK 端 interrupt 抛错时忽略；最终态由 result(error_during_execution) 决定
    }
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    if (this.consumerDone) {
      try {
        // 超时保护：避免 consumer 卡在等 prompt 流时 close 无限阻塞
        await Promise.race([this.consumerDone, new Promise<void>((r) => setTimeout(r, 500))])
      } catch {
        /* ignore */
      }
    }
  }

  // ─── Control methods（pass-through 到 SDK Query）─────────────────────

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
