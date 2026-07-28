/**
 * KimiCodeRuntimeSession — TurnOrientedSession 的 Kimi Code SDK 实现
 *
 * 继承 TurnOrientedSession 共享基类，实现 4 个原语：
 *   launchTurn / steer / doInterrupt / doClose
 *
 * 基类提供：prompt() 状态机分发、持久 outQueue + messages()、interrupt()/close() 模板。
 *
 * Session 级持久 event pump：首次 launchTurn() 或 steer() 时 idempotent 启动，
 * 通过 session.onEvent() 订阅 + EventQueue 桥接，持续处理事件直到 session 关闭。
 * steer 注入后新事件通过同一 onEvent 订阅产出，pump 不停止。
 *
 * delta 按 turn 内单桶累积，turn.ended 时 flush 全量文本/思考。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeContextUsageResult } from '../interface'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { toSDKMessage } from '../types'
import { convertEvent, getDeltaText, getDeltaTurnId, type KimiEvent } from './converter'

// ─── 动态类型（避免 zod v4 污染 daemon）────────────────────────────
export interface KimiSession {
  readonly id: string
  onEvent(listener: (event: KimiEvent) => void): () => void
  setApprovalHandler(handler: ((req: unknown) => { decision: string }) | undefined): void
  prompt(input: string): Promise<void>
  steer(input: string): Promise<void>
  cancel(): Promise<void>
  getUsage(): Promise<{ total?: { input_tokens?: number; output_tokens?: number } } | undefined>
  getStatus?(): Promise<{
    contextTokens: number
    maxContextTokens: number
    contextUsage: number
    model?: string
  }>
  close(): Promise<void>
}

export interface KimiHarness {
  close(): Promise<void>
}

// ─── EventQueue（push/pull 桥接）────────────────────────────────────
class EventQueue<T> {
  private items: T[] = []
  private resolvers: Array<(value: IteratorResult<T>) => void> = []
  private _done = false

  push(item: T): void {
    if (this._done) return
    const resolver = this.resolvers.shift()
    if (resolver) {
      resolver({ value: item, done: false })
      return
    }
    this.items.push(item)
  }

  close(): void {
    this._done = true
    for (const r of this.resolvers) {
      r({ value: undefined as unknown as T, done: true })
    }
    this.resolvers = []
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.items.length > 0) {
      return { value: this.items.shift()!, done: false }
    }
    if (this._done) {
      return { value: undefined as unknown as T, done: true }
    }
    return new Promise((resolve) => {
      this.resolvers.push(resolve)
    })
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.next() }
  }
}

// ─── 累积 buffer ───────────────────────────────��────────────────────

/** delta 事件无 messageId（仅 turnId），按 turn 内单桶累积 */
interface TurnBuffer {
  text: string
  thinking: string
}

// ─── init 参数 ───────────────────────────────────────────────────────
export interface KimiSessionInit {
  sessionId: string
  runtimeSessionId?: string
  harness: KimiHarness
  session: KimiSession
  /** beecodeai 系统提示词（仅对第一条用户消息注入） */
  systemPrompt?: string
}

// ─── KimiCodeRuntimeSession ───────────────────────────────��──────────

export class KimiCodeRuntimeSession extends TurnOrientedSession {
  readonly sessionId: string
  readonly runtimeSessionId: string
  private readonly harness: KimiHarness
  private readonly session: KimiSession
  private readonly systemPrompt?: string
  private systemPromptInjected = false

  // event pump 相关
  private eventQueue?: EventQueue<KimiEvent>
  private unsubEvents?: () => void
  private pumpStarted = false
  private pumpPromise?: Promise<void>

  constructor(init: KimiSessionInit) {
    super()
    this.sessionId = init.sessionId
    this.runtimeSessionId = init.runtimeSessionId ?? init.session.id
    this.harness = init.harness
    this.session = init.session
    this.systemPrompt = init.systemPrompt
  }

  // ─── TurnOrientedSession 原语 ─────────────────────────────────

  protected async launchTurn(text: string): Promise<void> {
    this.ensurePumpStarted()
    if (!this.systemPromptInjected && this.systemPrompt) {
      this.systemPromptInjected = true
      await this.session.prompt(`<system>\n${this.systemPrompt}\n</system>\n\n${text}`)
      return
    }
    await this.session.prompt(text)
  }

  protected async steer(text: string): Promise<boolean> {
    this.ensurePumpStarted()
    await this.session.steer(text)
    return true
  }

  protected async doInterrupt(): Promise<void> {
    try {
      await this.session.cancel()
    } catch {
      // cancel 可能因 turn 已结束而失败，忽略
    }
  }

  protected async doClose(): Promise<void> {
    // 关闭 event pump
    this.eventQueue?.close()
    this.unsubEvents?.()

    // 等待 pump 结束
    try {
      await this.pumpPromise
    } catch {
      // pump 可能已经以错误结束
    }

    // 关闭 SDK 资源
    try {
      await this.session.close()
    } catch {
      // ignore
    }
    try {
      await this.harness.close()
    } catch {
      // ignore
    }
  }

  // ─── context usage ────────────────────────────────────────────

  /** 获取当前上下文窗口用量（映射 getStatus） */
  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    try {
      const s = await this.session.getStatus?.()
      if (!s) {
        return {
          status: 'unavailable',
          reason: 'no_data',
          message: '无法获取 Kimi Code 上下文窗口状态。',
        }
      }
      return {
        status: 'available',
        level: 'basic',
        usage: {
          totalTokens: s.contextTokens,
          maxTokens: s.maxContextTokens,
          rawMaxTokens: s.maxContextTokens,
          percentage: s.contextUsage * 100,
          model: s.model ?? '',
          source: 'kimicode.getStatus',
        },
      }
    } catch {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: 'Kimi Code SDK getStatus() 调用失败。',
      }
    }
  }

  // ─── event pump（idempotent 启动）─────────────────────────────

  /**
   * 确保 event pump 已启动（幂等）。
   * 在首次 launchTurn() 或 steer() 调用时触发，
   * 不依赖 LongLivedSession 的启动顺序。
   */
  private ensurePumpStarted(): void {
    if (this.pumpStarted) return
    this.pumpStarted = true

    const queue = new EventQueue<KimiEvent>()
    this.eventQueue = queue
    this.unsubEvents = this.session.onEvent((event) => queue.push(event))
    this.session.setApprovalHandler(() => ({ decision: 'approved' }))

    // 启动 event pump（fire-and-forget，内部 catch 所有错误）
    this.pumpPromise = this.runEventPump(queue)
  }

  /**
   * Session 级持久 event pump。
   *
   * 持续处理事件直到 eventQueue 关闭（doClose 触发）。
   * turn.ended 时 flush buffer + push result + markTurnEnded + reset buffer，
   * 不结束循环——steer 注入后同一 turn 可能继续产出事件，
   * turn 完全结束后可能有新 turn 产生新事件。
   *
   * turn.ended 的 reason 字段决定终端类型：
   *   completed / 无 reason → success
   *   cancelled → interrupted/aborted
   *   failed / filtered → error result + dead
   */
  private async runEventPump(queue: EventQueue<KimiEvent>): Promise<void> {
    const buf: TurnBuffer = { text: '', thinking: '' }
    let turnInterrupted = false
    let deltaTextCount = 0
    let deltaThinkingCount = 0
    let currentTurnId = 0

    try {
      for await (const event of queue) {
        const type = typeof event.type === 'string' ? event.type : ''

        switch (type) {
          // ── delta：累积 + raw-only output ──
          case 'assistant.delta': {
            buf.text += getDeltaText(event)
            currentTurnId = getDeltaTurnId(event) || currentTurnId
            deltaTextCount++
            this.pushOutput({ raw: event, normalized: [], rawContentType: 'delta_chunk' })
            break
          }

          case 'thinking.delta': {
            buf.thinking += getDeltaText(event)
            currentTurnId = getDeltaTurnId(event) || currentTurnId
            deltaThinkingCount++
            this.pushOutput({ raw: event, normalized: [], rawContentType: 'delta_chunk' })
            break
          }

          // ── turn 结束：按 reason 分支 ──
          case 'turn.ended': {
            const reason = getTurnEndedReason(event)

            if (reason === 'failed' || reason === 'filtered') {
              const errMsg = getTurnEndedError(event) || `Turn ${reason}`
              this.pushOutput({
                raw: { turnEnded: 'failed', error: errMsg },
                normalized: [toSDKMessage({ type: 'result', status: 'error', text: errMsg })],
                rawContentType: 'error',
              })
              this.markDead(errMsg)
              return
            }

            // 构建 aggregated raw + 所有 normalized 批量产出
            const aggregatedRaw = {
              type: 'aggregated_text',
              text: buf.text,
              thinking: buf.thinking,
              turnReason: reason ?? 'completed',
              turnId: currentTurnId,
              chunkCount: {
                text: deltaTextCount,
                thinking: deltaThinkingCount,
              },
            }
            const normalized: SDKMessage[] = []
            if (buf.thinking) {
              normalized.push(toSDKMessage({ type: 'thinking', content: buf.thinking }))
            }
            if (buf.text) {
              normalized.push(toSDKMessage({ type: 'text', content: buf.text }))
            }

            if (reason === 'cancelled') {
              if (!turnInterrupted) {
                normalized.push(toSDKMessage({ type: 'interrupted' }))
              }
              this.pushOutput({ raw: aggregatedRaw, normalized, rawContentType: 'aggregated_text' })
              this.markTurnEnded()
            } else {
              let usage: unknown
              try {
                const u = await this.session.getUsage()
                if (u?.total) usage = u.total
              } catch {
                // getUsage 失败不影响主流程
              }
              normalized.push(
                toSDKMessage({
                  type: 'result',
                  status: 'success',
                  text: 'Turn completed',
                  usage,
                }),
              )
              this.pushOutput({ raw: aggregatedRaw, normalized, rawContentType: 'aggregated_text' })
              this.markTurnEnded()
            }

            buf.text = ''
            buf.thinking = ''
            turnInterrupted = false
            deltaTextCount = 0
            deltaThinkingCount = 0
            currentTurnId = 0
            break
          }

          // ── 错误：产出 error result + mark dead + 退出 ──
          case 'error': {
            const errMsg = getErrorMessage(event) || 'Kimi Code error'
            this.pushOutput({
              raw: event,
              normalized: [toSDKMessage({ type: 'result', status: 'error', text: errMsg })],
              rawContentType: 'error',
            })
            this.markDead(errMsg)
            return
          }

          // ── 中断 ──
          case 'turn.step.interrupted': {
            const errMsg = getErrorMessage(event)
            if (errMsg) {
              this.pushOutput({
                raw: event,
                normalized: [toSDKMessage({ type: 'result', status: 'error', text: errMsg })],
                rawContentType: 'error',
              })
              this.markDead(errMsg)
              return
            }
            turnInterrupted = true
            this.pushOutput({
              raw: event,
              normalized: [toSDKMessage({ type: 'interrupted' })],
              rawContentType: 'durable_event',
            })
            break
          }

          // ── 其他事件走 converter ──
          default: {
            const rms = convertEvent(event)
            if (rms.length > 0) {
              this.pushOutput({
                raw: event,
                normalized: rms.map(toSDKMessage),
                rawContentType: 'durable_event',
              })
            } else {
              // 未知事件类型：保留 raw 防止静默丢失（防御性）
              console.warn(`[kimicode] unknown event type: ${type}`, event)
              this.pushOutput({
                raw: event,
                normalized: [],
                rawContentType: 'durable_event',
              })
            }
            break
          }
        }
      }
    } finally {
      // pump 自然结束（queue closed）—— 确保资源清理
      this.unsubEvents?.()
    }
  }
}

function getTurnEndedReason(event: KimiEvent): string | undefined {
  const record = event as unknown as Record<string, unknown>
  if (typeof record.reason === 'string') return record.reason
  return undefined
}

function getTurnEndedError(event: KimiEvent): string | undefined {
  const record = event as unknown as Record<string, unknown>
  if (typeof record.error === 'string' && record.error) return record.error
  if (record.error && typeof record.error === 'object') {
    const e = record.error as Record<string, unknown>
    if (typeof e.message === 'string' && e.message) return e.message
  }
  if (typeof record.message === 'string' && record.message) return record.message
  return undefined
}

function getErrorMessage(event: KimiEvent): string | undefined {
  const record = event as unknown as Record<string, unknown>
  if (typeof record.message === 'string' && record.message) return record.message
  if (typeof record.error === 'string' && record.error) return record.error
  if (record.error && typeof record.error === 'object') {
    const error = record.error as Record<string, unknown>
    if (typeof error.message === 'string' && error.message) return error.message
  }
  return undefined
}
