/**
 * OpenCodeRuntimeSession — IRuntimeSession 的 OpenCode 实现
 *
 * 适配模式：每 turn 新建 SSE + promptAsync
 *   for await (userMsg of input) → event.subscribe() → promptAsync() → SSE → yield
 *
 * 关键约束（来自端到端验证）：
 * 1. 必须先订阅 SSE，后调用 promptAsync（否则丢失早期事件）
 * 2. 每 turn 新建 SSE 连接（for-await+break 会关闭 generator，不能复用）
 * 3. TextPart 只在 hasTimeEnd 时 yield（终态全量）
 * 4. ToolPart 只在 completed/error 时 yield
 * 5. interrupt: abort + currentStream.return() 双管齐下
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { OpencodeClient } from '@opencode-ai/sdk'
import type { AgentContext } from '../../services/system-prompt'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession, PromptResult, RuntimeInput } from '../interface'
import { combinedInputSource } from '../shared/combined-input'
import { InputInbox } from '../shared/input-inbox'
import { toSDKMessage } from '../types'
import { convertPart } from './converter'

/** OpenCodeRuntimeSession 初始化参数 */
export interface OpenCodeSessionInit {
  sessionId: string
  /** OpenCode session ID（ses_xxx） */
  opencodeSessionId: string
  /** OpenCode 客户端 */
  client: OpencodeClient
  /** agent 名称（可选） */
  agentName?: string
  /** model 配置（可选） */
  modelConfig?: { providerID: string; modelID: string }
  /** Agent 上下文（用于构建系统提示词，注入 beecodeai CLI 指令等） */
  agentContext?: AgentContext
  /** server 实例（自动启动时需要 close） */
  serverInstance?: { close(): void } | null
  input?: AsyncIterable<SDKUserMessage>
}

export class OpenCodeRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  /** OpenCode 服务端 session ID（ses_xxx），供调用方持久化等操作 */
  readonly opencodeSessionId: string
  /** OpenCode 客户端（供 getMessages 等历史查询复用） */
  get opencodeClient(): OpencodeClient {
    return this.client
  }
  private readonly client: OpencodeClient
  private readonly agentName?: string
  private readonly modelConfig?: { providerID: string; modelID: string }
  private readonly systemPrompt?: string
  private readonly serverInstance?: { close(): void } | null
  input?: AsyncIterable<SDKUserMessage>
  readonly #inputQueue = new InputInbox<SDKUserMessage>()
  #legacyInput?: AsyncIterable<SDKUserMessage>

  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _currentStream: AsyncGenerator<unknown> | null = null
  private _interrupted = false

  constructor(init: OpenCodeSessionInit) {
    this.sessionId = init.sessionId
    this.opencodeSessionId = init.opencodeSessionId
    this.client = init.client
    this.agentName = init.agentName
    this.modelConfig = init.modelConfig
    this.systemPrompt = init.agentContext ? buildSystemPrompt(init.agentContext) : undefined
    this.serverInstance = init.serverInstance
    this.#legacyInput = init.input
  }

  get status(): SessionStatus {
    return this._status
  }

  get lastTurnStartedAt(): number | undefined {
    return this._lastTurnAt
  }

  /** 标记 turn 开始（registry 调用） */
  markTurnStart(): void {
    if (this._status === 'dead' || this._status === 'closing') return
    this._status = 'turn-running'
    this._lastTurnAt = Date.now()
    this._interrupted = false
  }

  // ─── IRuntimeSession: prompt() ──────────────────────────────

  async prompt(input: RuntimeInput): Promise<PromptResult> {
    await this.#inputQueue.push({
      type: 'user',
      message: { role: 'user', content: input.text },
      parent_tool_use_id: null,
    } as unknown as SDKUserMessage)
    return { disposition: 'started-turn' }
  }

  // ─── IRuntimeSession 方法 ──────────────────────────────────────

  async *messages(): AsyncGenerator<SDKMessage> {
    try {
      for await (const userMsg of combinedInputSource(this.#legacyInput, this.#inputQueue)) {
        // 提取纯文本内容
        const text = extractTextContent(userMsg)
        if (!text) continue

        // 开始 turn
        this._status = 'turn-running'
        this._lastTurnAt = Date.now()

        // 1. 每 turn 新建 SSE（glm52 方案）
        const { stream } = await this.client.event.subscribe()
        this._currentStream = stream as AsyncGenerator<unknown>

        // 2. 先订阅后 prompt（关键顺序！）
        const promptBody: Record<string, unknown> = {
          parts: [{ type: 'text', text }],
        }
        if (this.agentName) {
          promptBody.agent = this.agentName
        }
        if (this.modelConfig) {
          promptBody.model = this.modelConfig
        }
        // 每轮注入系统提示词（OpenCode system 字段为 per-user-message，不复用历史）
        if (this.systemPrompt) {
          promptBody.system = this.systemPrompt
        }

        await this.client.session.promptAsync({
          path: { id: this.opencodeSessionId },
          body: promptBody as never,
        })

        // 3. 消费 SSE 事件到 session.idle
        //    用 Map 追踪本 turn 的 text/reasoning parts，idle 时 flush 兜底
        const pendingParts = new Map<string, { type: 'text' | 'thinking'; content: string }>()
        let hasResult = false
        let messageError: string | null = null
        let hasReceivedParts = false
        try {
          for await (const event of stream) {
            // 容错处理：event 可能是未声明的类型
            const e = event as { type?: string; properties?: Record<string, unknown> }
            if (!e.type) continue

            // 过滤非当前 session 的事件
            const props = e.properties as Record<string, unknown> | undefined
            const propSessionId = props?.sessionID as string | undefined
            if (propSessionId && propSessionId !== this.opencodeSessionId) continue

            switch (e.type) {
              case 'message.part.updated': {
                const part = props?.part as Record<string, unknown> | undefined
                if (part) {
                  hasReceivedParts = true
                  const partType = part.type as string
                  const partId = part.id as string

                  // 追踪 text/reasoning parts（用于 idle flush 兜底）
                  if (partType === 'text') {
                    const text = part.text as string
                    if (text && !part.synthetic && !part.ignored) {
                      pendingParts.set(partId, { type: 'text', content: text })
                    }
                  } else if (partType === 'reasoning') {
                    const text = part.text as string
                    if (text) {
                      pendingParts.set(partId, { type: 'thinking', content: text })
                    }
                  }

                  const runtimeMessages = convertPart(part)
                  for (const rm of runtimeMessages) {
                    // 已 yield 的 part 从 pending 中移除
                    if (rm.type === 'text' || rm.type === 'thinking') {
                      pendingParts.delete(partId)
                    }
                    yield toSDKMessage(rm)
                  }
                }
                break
              }
              case 'message.updated': {
                // 检测 message 级错误（模型调用失败）
                // SSE 事件结构: properties.info = MessageInfo { role, error, ... }
                // 不含 parts — parts 通过独立的 message.part.updated 事件发送
                const msgInfo = props?.info as Record<string, unknown> | undefined
                if (msgInfo?.error) {
                  const errInfo = msgInfo.error as Record<string, unknown>
                  const errData = errInfo.data as Record<string, unknown> | undefined
                  const errMsg =
                    (errData?.message as string) || (errInfo.name as string) || 'Unknown error'
                  const metadata = errData?.metadata as Record<string, unknown> | undefined
                  const url = metadata?.url as string | undefined
                  messageError = url ? `${errMsg} (${url})` : errMsg
                }
                break
              }
              case 'session.error': {
                // session 出错，产出 result-error（对齐 Claude SDK error_during_execution）
                // 优先用 message.updated 收集到的详细错误（含 API status/url），其次 session.error 自带
                const error = props?.error as { message?: string } | undefined
                const errMsg = messageError || error?.message || 'Session error'
                console.error(`[opencode-runtime] session ${this.sessionId} error: ${errMsg}`)
                if (!hasResult) {
                  yield toSDKMessage({
                    type: 'result',
                    status: 'error',
                    text: errMsg,
                  })
                  hasResult = true
                }
                this._status = 'dead'
                break
              }
              case 'session.idle': {
                // idle flush 兜底：yield 未通过终态产出的 text/reasoning parts
                for (const [, pending] of pendingParts) {
                  yield toSDKMessage({ type: pending.type, content: pending.content })
                }
                pendingParts.clear()

                // turn 完成
                if (!hasResult) {
                  // messageError 仅当未收到任何 parts 时才生效（完全失败）
                  // 有 parts 意味着模型产生了部分输出，不应被 error 覆盖
                  if (messageError && !hasReceivedParts) {
                    yield toSDKMessage({
                      type: 'result',
                      status: 'error',
                      text: `模型调用失败: ${messageError}`,
                    })
                    messageError = null
                  } else {
                    yield toSDKMessage({
                      type: 'result',
                      status: 'success',
                      text: 'Turn completed',
                    })
                  }
                  hasResult = true
                }
                // break 会关闭 stream（每 turn 新建，安全）
                break
              }
              case 'session.status': {
                // 检查是否出错
                const status = props?.status as { type?: string; message?: string } | undefined
                if (status?.type === 'retry') {
                  // 重试中，继续等待
                }
                break
              }
              default:
                // 其他事件（message.part.delta, session.status 等）忽略
                break
            }

            if (hasResult) break
          }
        } catch (err) {
          // SSE 流异常（如连接断开 / abort 中断）
          if (!hasResult) {
            if (this._interrupted) {
              yield toSDKMessage({ type: 'interrupted' })
              // 中断已处理，跳过后续补发逻辑
              this._currentStream = null
              this._interrupted = false
              if (this._status === 'turn-running') {
                this._status = 'idle'
              }
              continue // 回到外层 for-await，接收下一条 userMsg
            } else {
              const errMsg = err instanceof Error ? err.message : String(err)
              console.error(`[opencode-runtime] session ${this.sessionId} SSE error: ${errMsg}`)
              yield toSDKMessage({
                type: 'result',
                status: 'error',
                text: errMsg,
              })
              this._status = 'dead'
              return
            }
          }
        }

        this._currentStream = null

        // SSE 正常结束但未产出 result（被 stream.return() 中断）
        if (!hasResult && this._interrupted) {
          yield toSDKMessage({ type: 'interrupted' })
        }
        this._interrupted = false

        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
      }
    } finally {
      this.#inputQueue.close()
      // 清理 server 实例（如果是自动启动的）
      if (this.serverInstance) {
        try {
          this.serverInstance.close()
        } catch {
          // ignore
        }
      }
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running') return
    this._interrupted = true

    // 双管齐下：abort + 关闭 stream
    try {
      await this.client.session.abort({
        path: { id: this.opencodeSessionId },
      })
    } catch {
      // abort 可能失败，忽略
    }

    // 主动关闭当前 stream，让内层 for-await 收到 done
    if (this._currentStream) {
      try {
        await this._currentStream.return(undefined)
      } catch {
        // stream 可能已关闭，忽略
      }
      this._currentStream = null
    }
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    this.#inputQueue.close()

    // 关闭当前 stream
    if (this._currentStream) {
      try {
        await this._currentStream.return(undefined)
      } catch {
        // ignore
      }
      this._currentStream = null
    }

    // 清理 server 实例
    if (this.serverInstance) {
      try {
        this.serverInstance.close()
      } catch {
        // ignore
      }
    }
  }
}

// ─── helpers ──────────────────────────────────────────────────────────

/**
 * 从 SDKUserMessage 中提取纯文本内容。
 * 取 text block 的文本内容，跳过 tool_result 等非文本内容。
 */
function extractTextContent(msg: SDKUserMessage): string {
  const content = (msg as unknown as Record<string, unknown>)?.message
  if (!content) return ''

  const msgContent = (content as Record<string, unknown>)?.content
  if (typeof msgContent === 'string') return msgContent
  if (!Array.isArray(msgContent)) return ''

  const parts: string[] = []
  for (const block of msgContent) {
    if (block && typeof block === 'object' && 'type' in block) {
      if (block.type === 'text' && 'text' in block) {
        parts.push(block.text as string)
      }
    }
  }
  return parts.join('\n')
}
