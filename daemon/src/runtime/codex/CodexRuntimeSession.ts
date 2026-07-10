/**
 * CodexRuntimeSession — IRuntimeSession 的 app-server 实现
 *
 * 适配模式：拉-驱-推 循环
 *   for await (userMsg of input) → client.turn.run() → onEvent → EventQueue → yield
 *
 * 输入通过构造时的 input 流注入（Route S）。
 * 每个 turn 使用 turn.run()（内置 notification 订阅/turnId 过滤/completionTimeoutMs 兜底），
 * onEvent 回调将事件推入 EventQueue，messages() 生成器从 EventQueue 拉取并流式 yield。
 *
 * interrupt() 通过 AbortSignal 中断 turn.run()。
 */

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { ManagedAppServerClient } from 'codex-app-server-client'
import type { SessionStatus } from '../../session/sdk-adapter'
import type { IRuntimeSession } from '../interface'
import { toSDKMessage } from '../types'
import { EventQueue, type TurnEvent } from './event-queue'
import type { AppServerThreadItem } from './message-mapper'
import { convertThreadItem } from './message-mapper'

/** CodexRuntimeSession 初始化参数 */
export interface CodexSessionInit {
  sessionId: string
  /** app-server 客户端（已连接、已握手） */
  client: ManagedAppServerClient
  /** Codex thread ID */
  threadId: string
  /** Prompt 输入流（Route S: consumeEvents AsyncIterable） */
  input: AsyncIterable<SDKUserMessage>
  /** model 名称 */
  model?: string
  /** reasoning effort: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' */
  effort?: string
}

export class CodexRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly client: ManagedAppServerClient
  readonly threadId: string
  private readonly input: AsyncIterable<SDKUserMessage>
  private readonly model: string
  private readonly effort: string | undefined
  private _status: SessionStatus = 'idle'
  private _lastTurnAt: number | undefined
  private _abortController: AbortController | null = null
  private _interrupted = false
  private _currentTurnId: string | null = null

  constructor(init: CodexSessionInit) {
    this.sessionId = init.sessionId
    this.client = init.client
    this.threadId = init.threadId
    this.input = init.input
    this.model = init.model ?? 'codex'
    this.effort = init.effort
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
      for await (const userMsg of this.input) {
        // 提取纯文本内容（过滤 tool_result — Codex 自己管理工具上下文）
        const text = extractTextContent(userMsg)
        if (!text) continue

        // 开始 turn
        this._status = 'turn-running'
        this._lastTurnAt = Date.now()
        this._abortController = new AbortController()

        // EventQueue 桥接 onEvent 回调 → messages() 生成器
        const eventQueue = new EventQueue<TurnEvent>()

        // 启动 turn.run()（非阻塞，onEvent 推入 queue）
        const turnPromise = this.client.turn
          .run(
            {
              threadId: this.threadId,
              input: [{ type: 'text', text, text_elements: [] }],
              ...(this.effort
                ? {
                    effort: this.effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh',
                  }
                : {}),
            },
            {
              signal: this._abortController.signal,
              completionTimeoutMs: 60 * 60 * 1000, // 1h 兜底
              onEvent: (event) => {
                eventQueue.push({
                  method: event.method,
                  params: event.params as Record<string, unknown>,
                })
              },
            },
          )
          .then(
            () => eventQueue.close(),
            (err) => eventQueue.error(err instanceof Error ? err : new Error(String(err))),
          )

        // 流式消费事件
        let turnError: Error | null = null
        for await (const event of eventQueue) {
          switch (event.method) {
            // ── item/completed: 完整 ThreadItem（userMessage / reasoning / agentMessage /
            //     fileChange / commandExecution / mcpToolCall / webSearch / plan）──
            case 'item/completed': {
              const item = event.params.item as AppServerThreadItem
              if (!item) break
              const rms = convertThreadItem(item)
              for (const rm of rms) {
                yield toSDKMessage(rm)
              }
              break
            }

            // ── turn/completed: Turn 结束（成功或失败）──
            case 'turn/completed': {
              const turn = event.params.turn as {
                status?: string
                error?: { message?: string; codexErrorInfo?: unknown } | null
              }
              if (turn?.status === 'failed') {
                const errMsg = turn.error?.message ?? 'Turn failed'
                console.error(
                  `[codex-runtime] session ${this.sessionId} turn failed:`,
                  errMsg.slice(0, 500),
                )
                yield toSDKMessage({
                  type: 'result',
                  status: 'error',
                  text: errMsg,
                })
              } else {
                yield toSDKMessage({
                  type: 'result',
                  status: 'success',
                  text: 'Turn completed',
                })
              }
              break
            }

            // ── turn/started: 保存 turnId 供 interrupt() 使用 ──
            case 'turn/started':
              if (event.params.turn && typeof event.params.turn === 'object') {
                this._currentTurnId = (event.params.turn as { id?: string }).id ?? null
              }
              break

            // ── 以下为 TurnStreamCollector 订阅但本项目主动忽略的事件 ──

            // item/started — item 生命周期开始通知，item/completed 已有完整数据，不需要
            case 'item/started':
              break

            // item/agentMessage/delta — 模型文本流式增量（逐 token）
            // 忽略原因：item/completed 一次性拿到完整文本，流式增量消息量太大（一次 turn 30+ 条），
            //           Boss 明确指示不加，避免前端噪音和带宽浪费
            case 'item/agentMessage/delta':
              break

            // ── 以下不会经过 TurnStreamCollector，仅 onNotification 通道可能收到 ──

            // error — 全局错误通知
            // turn/completed.turn.error 已携带同样的错误信息，此事件在 TurnStreamCollector
            // 不订阅，仅在 onNotification 层 log（见 CodexRuntime.ts）
            case 'error':
              break

            // item/reasoning/textDelta — 推理过程流式增量
            // 忽略原因：item/completed 已拿到完整 reasoning 内容（通过 convertThreadItem
            //           → thinking RuntimeMessage），不需要逐 token 推送到前端
            case 'item/reasoning/textDelta':
              break

            // item/reasoning/summaryTextDelta — 推理摘要流式增量
            // 忽略原因：同上，完整摘要通过 item/completed 拿到
            case 'item/reasoning/summaryTextDelta':
              break

            // item/reasoning/summaryPartAdded — 推理摘要块完成
            // 忽略原因：同上
            case 'item/reasoning/summaryPartAdded':
              break

            // item/commandExecution/outputDelta — 命令执行实时输出流
            // 忽略原因：item/completed 的 function_call_output 已包含完整 stdout/stderr，
            //          流式增量不需要推送到前端（一次命令可能产生上百条 delta）
            case 'item/commandExecution/outputDelta':
              break

            // item/fileChange/outputDelta — 文件变更流式输出
            // 忽略原因：文件写操作完成后由 item/completed 的 function_call_output 携带
            //          完整结果，流式增量不需要
            case 'item/fileChange/outputDelta':
              break

            // turn/diff/updated — 代码变更 diff 更新
            // 忽略原因：前端暂无 diff 展示需求，app-server 也较少发送此事件
            case 'turn/diff/updated':
              break

            // turn/plan/updated — 执行计划更新
            // 忽略原因：前端暂无 plan 展示需求
            case 'turn/plan/updated':
              break

            default:
              break
          }
        }

        // 检查 turn.run() 的最终结果
        turnError = eventQueue.errorValue

        try {
          await turnPromise
        } catch (err) {
          turnError = err instanceof Error ? err : new Error(String(err))
        }

        this._abortController = null

        if (turnError) {
          if (this._interrupted) {
            yield toSDKMessage({ type: 'interrupted' })
          } else {
            const errMsg = turnError.message
            console.error(`[codex-runtime] session ${this.sessionId} turn error: ${errMsg}`)
            // 使用 result/error 而非 terminated：让错误消息进入 chat 显示流，
            // toSDKMessage 自动注入 errors 数组，前端据此区分 API 错误与用户中断
            yield toSDKMessage({
              type: 'result',
              status: 'error',
              text: errMsg,
            })
            this._status = 'dead'
            return
          }
        }

        this._interrupted = false
        if (this._status === 'turn-running') {
          this._status = 'idle'
        }
      }
    } finally {
      // stream 结束 → 关闭 app-server client
      try {
        await this.client.close()
      } catch {
        // ignore close errors
      }
    }
  }

  async interrupt(): Promise<void> {
    if (this._status !== 'turn-running' || !this._abortController) return
    this._interrupted = true

    // 先尝试礼貌的 turn/interrupt
    if (this._currentTurnId) {
      try {
        await this.client.turn.interrupt({
          threadId: this.threadId,
          turnId: this._currentTurnId,
        })
      } catch {
        // interrupt 可能因 turn 已结束而失败，忽略
      }
    }

    // 兜底：abort signal（中断客户端等待）
    this._abortController.abort()
  }

  async close(): Promise<void> {
    if (this._status === 'dead') return
    this._status = 'closing'
    try {
      if (this._abortController) {
        this._interrupted = true
        this._abortController.abort()
      }
      await this.client.close()
    } catch (e) {
      console.warn(`[CodexRuntimeSession] close error (session=${this.sessionId}):`, e)
    }
  }

  markTurnStart(): void {
    if (this._status === 'dead' || this._status === 'closing') return
    this._status = 'turn-running'
    this._lastTurnAt = Date.now()
  }
}

// ─── helpers ──────────────────────────────────────────────────────────

/**
 * 从 SDKUserMessage 中提取纯文本内容。
 * 只取 text block 的文本内容，跳过 tool_result 等非文本内容。
 */
function extractTextContent(msg: SDKUserMessage): string {
  const content = msg?.message?.content
  if (!content) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && 'text' in block) {
      parts.push(block.text)
    }
    // 跳过 tool_result — Codex 自己管理工具上下文
  }
  return parts.join('\n')
}
