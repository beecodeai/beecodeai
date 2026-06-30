/**
 * LongLivedSession — SDK Query 长生命周期容器
 *
 * 设计核心：一个 sessionId ↔ 一个 SDK 子进程 ↔ 多 turn。
 *
 * 两层架构：
 *   - 生产路径（Route S）：LongLivedSession 代理 IRuntimeSession
 *     · input: consumeEvents AsyncIterable → runtime.createSession() 注入
 *     · output: messages() → events 回调 → buffer
 *   - 测试路径：直接创建 SDK query()（兼容现有测试）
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
import type { IRuntimeSession } from '../runtime/interface'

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
  /** (Route S 生产路径) Runtime session — 存在时代理到 IRuntimeSession */
  runtimeSession?: IRuntimeSession
  /** (测试兼容路径) Claude SDK Options */
  options?: Options
  /** (测试兼容路径) 外部传入的 prompt 流 */
  prompt?: AsyncIterable<SDKUserMessage>
  events?: Partial<SessionEvents>
  /** (测试兼容路径) 可注入工厂 */
  queryFactory?: QueryFactory
}

export class LongLivedSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly query?: Query
  private readonly runtimeSession?: IRuntimeSession
  private readonly events: Partial<SessionEvents>
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private consumerDone: Promise<void> | null = null

  constructor(init: LongLivedSessionInit) {
    this.sessionId = init.sessionId
    this.events = init.events ?? {}

    // Route S（生产路径）：使用 IRuntimeSession 代理
    if (init.runtimeSession) {
      this.runtimeSession = init.runtimeSession
      return
    }

    // 原有路径（测试兼容）：直接创建 SDK query
    const factory = init.queryFactory ?? sdkQueryDefault
    this.query = factory({
      prompt: init.prompt!,
      options: init.options!,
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

  /** IRuntimeSession.messages() — 消息输出流（拉模型） */
  async *messages(): AsyncGenerator<SDKMessage> {
    // 统一消息源：Route S 代理到 runtimeSession，兼容路径直接消费 SDK query
    const source = this.runtimeSession ? this.runtimeSession.messages() : this.query!

    try {
      for await (const msg of source) {
        // 统一触发 events（两条路径共享同一段逻辑，修复 Route S 裸代理缺陷）
        this.events.onMessage?.(msg)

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
        yield msg
      }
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

  /** 内部：后台消费 messages()（保留 for backward compat） */
  private async runConsumer(): Promise<void> {
    for await (const _ of this.messages()) {
      /* drain — events triggered inside messages() */
    }
  }

  markTurnStart(): void {
    if (this._status === 'dead' || this._status === 'closing') return
    this._status = 'turn-running'
    this._lastTurnAt = Date.now()
  }

  async interrupt(): Promise<void> {
    if (this.runtimeSession) {
      await this.runtimeSession.interrupt()
      return
    }
    if (this._status !== 'turn-running') return
    try {
      await this.query!.interrupt()
    } catch {
      // SDK 端 interrupt 抛错时忽略
    }
  }

  async close(): Promise<void> {
    if (this.runtimeSession) {
      await this.runtimeSession.close()
      return
    }
    if (this._status === 'dead') return
    this._status = 'closing'
    if (this.consumerDone) {
      try {
        await Promise.race([this.consumerDone, new Promise<void>((r) => setTimeout(r, 500))])
      } catch {
        /* ignore */
      }
    }
  }

  // ─── Control methods（pass-through 到 SDK Query）─────────────────────

  private requireQuery(): Query {
    if (!this.query) {
      throw new Error('LongLivedSession: query not available (Route S path)')
    }
    return this.query
  }

  setModel(model?: string): Promise<void> {
    return this.requireQuery().setModel(model)
  }
  setPermissionMode(mode: PermissionMode): Promise<void> {
    return this.requireQuery().setPermissionMode(mode)
  }
  setMaxThinkingTokens(n: number | null): Promise<void> {
    return this.requireQuery().setMaxThinkingTokens(n)
  }
  initializationResult(): ReturnType<Query['initializationResult']> {
    return this.requireQuery().initializationResult()
  }
  supportedCommands(): ReturnType<Query['supportedCommands']> {
    return this.requireQuery().supportedCommands()
  }
  supportedModels(): ReturnType<Query['supportedModels']> {
    return this.requireQuery().supportedModels()
  }
  supportedAgents(): ReturnType<Query['supportedAgents']> {
    return this.requireQuery().supportedAgents()
  }
  mcpServerStatus(): ReturnType<Query['mcpServerStatus']> {
    return this.requireQuery().mcpServerStatus()
  }
  async getContextUsage(): ReturnType<Query['getContextUsage']> {
    if (this.runtimeSession) {
      // Claude-only 能力透传；Codex/OpenCode 无此方法，明确报错
      const session = this.runtimeSession as {
        getContextUsage?: () => ReturnType<Query['getContextUsage']>
      }
      if (session.getContextUsage) {
        return session.getContextUsage()
      }
      throw new Error('LongLivedSession: getContextUsage not available for this runtime session')
    }
    return this.requireQuery().getContextUsage()
  }
  reloadPlugins(): ReturnType<Query['reloadPlugins']> {
    return this.requireQuery().reloadPlugins()
  }
  accountInfo(): ReturnType<Query['accountInfo']> {
    return this.requireQuery().accountInfo()
  }
  seedReadState(path: string, mtime: number): Promise<void> {
    return this.requireQuery().seedReadState(path, mtime)
  }
  reconnectMcpServer(name: string): Promise<void> {
    return this.requireQuery().reconnectMcpServer(name)
  }
  toggleMcpServer(name: string, enabled: boolean): Promise<void> {
    return this.requireQuery().toggleMcpServer(name, enabled)
  }
  setMcpServers(
    servers: Parameters<Query['setMcpServers']>[0],
  ): ReturnType<Query['setMcpServers']> {
    return this.requireQuery().setMcpServers(servers)
  }
  stopTask(taskId: string): Promise<void> {
    return this.requireQuery().stopTask(taskId)
  }
  backgroundTasks(toolUseId?: string): Promise<boolean> {
    return this.requireQuery().backgroundTasks(toolUseId)
  }
  readFile(
    path: string,
    options?: Parameters<Query['readFile']>[1],
  ): ReturnType<Query['readFile']> {
    return this.requireQuery().readFile(path, options)
  }
  rewindFiles(
    userMessageId: string,
    options?: Parameters<Query['rewindFiles']>[1],
  ): ReturnType<Query['rewindFiles']> {
    return this.requireQuery().rewindFiles(userMessageId, options)
  }
  applyFlagSettings(settings: Parameters<Query['applyFlagSettings']>[0]): Promise<void> {
    return this.requireQuery().applyFlagSettings(settings)
  }
}
