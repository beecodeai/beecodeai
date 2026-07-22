/**
 * CodeBuddyRuntimeSession — IRuntimeSession 的 CodeBuddy V1 Query API 实现
 *
 * 关键事实：CodeBuddy 的 V1 `query()` 是「单轮」的——CLI 每轮产出一条
 * `result` 消息，SDK 的 createIterator 在首个 `result` 处无条件 break
 * （lib/query.js）。这与 Claude SDK 的 V1 `query()`（跨轮持续产出）不同构。
 * 因此本类基于 TurnOrientedSession：每个 turn 用一次独立的 V1 `query()`，
 * 后续轮通过 `options.resume` 复用同一 session（prompt 传本轮首条文本 →
 * hasPrompt=true → CLI 不重放历史），mid-turn 注入通过本轮 query 的
 * `streamInput(inbox)` 并发写入 stdin 实现。
 *
 * 对比 ClaudeRuntimeSession（单持久 query + prompt=inbox）：
 * - 相同点：mid-turn 注入均通过 SDK streamInput 原生支持。
 * - 不同点：CodeBuddy 每轮新建 query（新 CLI 进程），故 system/init 每轮
 *   都会产出，需要 dedup；cgroup PID 每轮重新 attach（cgroup.procs 写入，
 *   子进程继承，符合预期）。
 */

import type { Options, Query, UserMessage } from '@tencent-ai/agent-sdk'
import { query as sdkQuery } from '@tencent-ai/agent-sdk'
import type { RuntimeResourceScope } from '../../resources/interface'
import { InputInbox } from '../shared/input-inbox'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { toSDKMessage } from '../types'
import { convertCodeBuddyMessage } from './converter'

/** CodeBuddyRuntimeSession 初始化参数 */
export interface CodeBuddySessionInit {
  /** daemon 预生成的 session ID（持久化用） */
  sessionId: string
  /** 每轮 query 共享的基础 Options（不含 sessionId/resume，由本类按轮填充） */
  baseOptions: Options
  /**
   * 复用/恢复的 CodeBuddy 服务端 session ID（持久化到 runtime_session_id）。
   * 恢复场景 = runtimeSessionId；新建场景 = sessionId。
   */
  codebuddySessionId: string
  /** 首轮模式：resume（恢复已有 session）/ new（新建） */
  initialMode: 'resume' | 'new'
  /** 资源管控 scope（框架注入，用于 attach CLI 进程 PID） */
  resourceScope?: RuntimeResourceScope
  /**
   * fallback 到新 session 后，把真实生效的 CodeBuddy session id 持久化到
   * DB（runtime_session_id）。调用方注入（最佳努力，失败不影响本次 turn）。
   * 不传则在 fallback 后仅更新内存中的 codebuddySessionId。
   */
  persistSessionId?: (codebuddySessionId: string) => void | Promise<void>
}

type TurnMode = 'new' | 'resume'

export class CodeBuddyRuntimeSession extends TurnOrientedSession {
  readonly sessionId: string
  get runtimeSessionId(): string {
    return this.codebuddySessionId
  }
  /** CodeBuddy 服务端 session ID，供调用方持久化到 runtime_session_id。
   *  fallback 到新 session 后可被更新为真实生效的 id。 */
  codebuddySessionId: string
  private readonly baseOptions: Options
  private readonly resourceScope?: RuntimeResourceScope
  private readonly persistSessionId?: (codebuddySessionId: string) => void | Promise<void>

  private currentMode: TurnMode
  private resumeId: string
  private fallbackTried = false

  private activeQuery: Query | null = null
  private inbox: InputInbox<UserMessage> | null = null
  private _interrupted = false
  private initYielded = false

  constructor(init: CodeBuddySessionInit) {
    super()
    this.sessionId = init.sessionId
    this.baseOptions = init.baseOptions
    this.codebuddySessionId = init.codebuddySessionId
    this.resourceScope = init.resourceScope
    this.persistSessionId = init.persistSessionId
    this.currentMode = init.initialMode
    this.resumeId = init.codebuddySessionId
  }

  // ─── 原语 1: launchTurn（起一个新轮）─────────────────────────────

  protected async launchTurn(text: string): Promise<void> {
    let query = this.createQuery(text)
    this.activeQuery = query
    this.inbox = new InputInbox<UserMessage>()

    try {
      // 等待 CLI 就绪（spawn + initialize）→ PID 可用，fail-closed attach
      await query.connect()
    } catch (err) {
      // resume 失败（本地历史被清理/换机器/配置变更）→ fallback 新建，保活
      if (this.currentMode === 'resume' && !this.fallbackTried) {
        this.fallbackTried = true
        console.warn(
          `[codebuddy] resume failed for session ${this.sessionId}, falling back to new session: ${String(err)}`,
        )
        // 先关闭失败的旧 query：SDK 仅在迭代 finally 调私有 cleanup() 才释放
        // session lock / 关闭 transport；此处迭代未启动，必须手动 closeQuery，
        // 否则残留 CLI 子进程 + session lock（下次 resume 报 "already in use"）。
        await this.closeQuery(query)
        this.currentMode = 'new'
        query = this.createQuery(text)
        this.activeQuery = query
        await query.connect()
      } else {
        throw err
      }
    }

    // fail-closed PID attach（每轮新进程，各自挂入 cgroup）
    if (this.resourceScope) {
      const pid = this.getPid(query)
      if (pid !== undefined) {
        try {
          await this.resourceScope.attachPid(pid)
        } catch (attachErr: unknown) {
          console.error(
            `[codebuddy] attachPid failed for session ${this.sessionId} (pid=${pid}): ${String(attachErr)}, failing closed`,
          )
          // fail-closed：必须真正关闭 CLI（而非仅 interrupt），否则未挂入 cgroup 的
          // 子进程泄漏。
          await this.closeQuery(query)
          throw attachErr
        }
      } else {
        console.error(
          `[codebuddy] PID not available for session ${this.sessionId}, cgroup attach impossible, failing closed`,
        )
        await this.closeQuery(query)
        throw new Error('cgroup attach failed: CLI process PID not available')
      }
    }

    // 记录真实生效的 CodeBuddy session id，供后续轮 resume 与调用方持久化：
    // - new / fallback 新建路径：CLI 用 options.sessionId = this.sessionId
    // - resume 路径（未 fallback）：CLI 用 options.resume = 初始 resumeId
    const activeId = this.currentMode === 'new' ? this.sessionId : this.resumeId
    this.resumeId = activeId
    if (this.codebuddySessionId !== activeId) {
      // fallback 后 active session id 变化 → 同步暴露字段并持久化到 DB，
      // 避免下一轮重复 resume 已失效的旧 runtimeSessionId，且 DB runtime_session_id 保持一致
      this.codebuddySessionId = activeId
      try {
        await this.persistSessionId?.(activeId)
      } catch (persistErr) {
        console.error(
          `[codebuddy] failed to persist fallback session id ${activeId} for ${this.sessionId}: ${String(persistErr)}`,
        )
      }
    }
    this.currentMode = 'resume'

    // 启动后台输入流（mid-turn 注入通道）与输出消费循环。
    // streamInput 失败必须受控处理：未处理的 rejection 会让 session 永远停在
    // running 且无终态。这里产出 error 并 markDead 以给出明确终态，并真正关闭 CLI。
    void query.streamInput(this.inbox).catch((streamErr: unknown) => {
      console.error(
        `[codebuddy] streamInput failed for session ${this.sessionId}: ${String(streamErr)}, terminating session`,
      )
      this.pushOutput({
        raw: { error: `streamInput failed: ${String(streamErr)}` },
        normalized: [
          toSDKMessage({
            type: 'result',
            status: 'error',
            text: `streamInput failed: ${String(streamErr)}`,
          }),
        ],
        rawContentType: 'error',
      })
      this.markDead(`streamInput failed: ${String(streamErr)}`)
      void this.closeQuery(query)
    })
    void this.drainQuery(query)
  }

  /** 按当前模式构造一轮 query：首条文本作为 prompt（hasPrompt=true → 不重放历史） */
  private createQuery(text: string): Query {
    const options: Options = { ...this.baseOptions }
    if (this.currentMode === 'resume') {
      delete (options as Record<string, unknown>).sessionId
      options.resume = this.resumeId
    } else {
      delete (options as Record<string, unknown>).resume
      options.sessionId = this.sessionId
    }
    return sdkQuery({ prompt: text, options })
  }

  // ─── 原语 2: steer（mid-turn 注入当前活跃轮）──────────────────────

  protected async steer(text: string): Promise<boolean> {
    if (!this.inbox || !this.activeQuery) return false
    await this.inbox.push(this.buildUserMessage(text))
    return true
  }

  // ─── 原语 3: doInterrupt ─────────────────────────────────────────

  protected async doInterrupt(): Promise<void> {
    this._interrupted = true
    try {
      await this.activeQuery?.interrupt()
    } catch {
      // SDK 端 interrupt 抛错时忽略
    }
  }

  // ─── 原语 4: doClose ────────────────────────────────────────────

  protected async doClose(): Promise<void> {
    try {
      this.inbox?.close()
    } catch {
      /* best-effort */
    }
    // 真正关闭 active query（closeQuery: return + 私有 cleanup 释放 lock / 关闭 transport），
    // 否则 CLI 子进程与 session lock 泄漏。
    try {
      await this.closeQuery(this.activeQuery)
    } catch {
      /* best-effort */
    }
  }

  // ─── 输出消费循环 ───────────────────────────────────────────────

  private async drainQuery(query: Query): Promise<void> {
    const inbox = this.inbox
    // CodeBuddy CLI 在流式输出过程中会增量重发同一 assistant message
    //（message.id 不变，content 逐步补全）。去重：同一 turn 内同 id 只保留最后一次。
    let lastAssistantMsgId: string | null = null
    try {
      for await (const msg of query) {
        const m = msg as { type: string; subtype?: string; message?: { id?: string } }

        // system/init 仅首轮产出 normalized，后续轮 raw-only
        if (m.type === 'system' && m.subtype === 'init') {
          if (this.initYielded) {
            this.pushOutput({ raw: msg, normalized: [], rawContentType: 'durable_event' })
            continue
          }
          this.initYielded = true
        }

        // assistant message 同 turn 去重：中间版本 raw-only，最后完整版 raw+normalized
        if (m.type === 'assistant') {
          const msgId = m.message?.id
          if (msgId) {
            if (lastAssistantMsgId === msgId) {
              this.pushOutput({ raw: msg, normalized: [], rawContentType: 'delta_chunk' })
              continue
            }
            lastAssistantMsgId = msgId
          }
        }

        const sdk = convertCodeBuddyMessage(msg)
        if (sdk) {
          this.pushOutput({ raw: msg, normalized: [sdk], rawContentType: 'sdk_message' })
        } else {
          // converter 返回 null（task_started/progress/未知消息类型）→ raw-only 保留
          this.pushOutput({ raw: msg, normalized: [], rawContentType: 'durable_event' })
        }

        if (m.type === 'result') {
          if (this._interrupted) {
            this.pushOutput({
              raw: { type: 'interrupted' },
              normalized: [toSDKMessage({ type: 'interrupted' })],
              rawContentType: 'sdk_message',
            })
            this._interrupted = false
          }
          this.markTurnEnded()
        }
      }
    } catch (err) {
      if (this._interrupted) {
        // 用户 interrupt 触发 CLI 产出 error result（SDK 抛 ExecutionError，不 yield 该 result）
        // → 视为正常中断：产出 interrupted 并回到可用状态，而非把 session 打死。
        this.pushOutput({
          raw: { type: 'interrupted' },
          normalized: [toSDKMessage({ type: 'interrupted' })],
          rawContentType: 'sdk_message',
        })
        this._interrupted = false
        this.markTurnEnded()
      } else {
        const errMsg = err instanceof Error ? err.message : String(err)
        this.pushOutput({
          raw: { status: 'error', text: errMsg },
          normalized: [toSDKMessage({ type: 'result', status: 'error', text: errMsg })],
          rawContentType: 'error',
        })
        this.markDead(errMsg)
        // 迭代抛错 → SDK 的 finally 本应 cleanup，但保险起见显式关闭 CLI，
        // 避免子进程 / session lock 泄漏。
        void this.closeQuery(query)
      }
    } finally {
      // 轮结束 → streamInput 的 inbox 关闭，避免悬挂的 reader
      try {
        inbox?.close()
      } catch {
        /* best-effort */
      }
    }
  }

  // ─── 辅助 ───────────────────────────────────────────────────────

  private buildUserMessage(text: string): UserMessage {
    return {
      type: 'user',
      session_id: this.codebuddySessionId,
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    }
  }

  /** 从 query 的 transport 取 CLI 进程 PID（私有字段，无公共 API） */
  private getPid(query: Query): number | undefined {
    const transport = (query as unknown as { transport?: { process?: { pid?: number } } }).transport
    return transport?.process?.pid
  }

  /**
   * 真正关闭一个 CodeBuddy V1 Query / CLI 子进程。
   *
   * 关键事实（来自 `@tencent-ai/agent-sdk/lib/query.js`）：
   * - `query.return()` 仅调用 `interrupt()`，**不会** close transport / 释放 session lock。
   * - 真正释放 lock + 关闭 transport 的私有 `cleanup()` 只会在 `createIterator()` 的
   *   `finally` 中触发。**若迭代未自然走到 finally**（resume 失败 fallback、attach
   *   失败、PID 缺失、session.close、streamInput/迭代异常），`query.return()` 不足以
   *   释放资源 → CLI 子进程与 session lock 泄漏。
   *
   * 因此这里：先 `return()`（best-effort 优雅中断），再调用私有 `cleanup()`（释放
   * lock + 关闭 transport）；SDK 无 cleanup 时退化为直接 `transport.close()`。
   */
  private async closeQuery(query: Query | null): Promise<void> {
    if (!query) return
    const q = query as unknown as {
      return?: () => Promise<unknown>
      cleanup?: () => void | Promise<void>
      transport?: { close?: () => void | Promise<void> }
    }
    // 1) 优雅中断（best-effort）
    try {
      await q.return?.()
    } catch {
      /* best-effort */
    }
    // 2) 真正释放资源：优先私有 cleanup()（同时释放 session lock + 关闭 transport）
    try {
      if (typeof q.cleanup === 'function') {
        await q.cleanup()
      } else {
        await q.transport?.close?.()
      }
    } catch {
      // 兜底：cleanup 抛错时仍尝试直接关闭 transport
      try {
        await q.transport?.close?.()
      } catch {
        /* best-effort */
      }
    }
  }
}
