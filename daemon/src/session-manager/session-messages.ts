/**
 * 会话消息的读取视图：分页查询与实时消息流（SSE 的底层 AsyncIterable）。
 *
 * 只读 message store，并用 live buffer 补上增量；写侧见 daemon/src/session/message-commit.ts。
 * 没有新增状态：打开 reader、注册 live 监听、关闭都由本模块的函数自己收尾。
 */

import { existsSync } from 'node:fs'

import { RpcError } from '../errors'
import type { SequencedEvent, SessionStreamBuffer } from '../session/buffer'
import type { SessionMessageEvent } from '../session/message-event'
import { sequencedEventToSessionMessageEvent } from '../session/message-event'
import { ControlFactSchema } from '../session/message-projector'
import { SessionMessageReader } from '../session/message-store/sqlite-store'
import type { NormalizedSessionMessage } from '../session/message-store/types'
import { normalizedSessionMessageToSequencedEvent } from '../session/normalized-message-event'
import type { EnsureSessionRequest, SessionEntry } from './session-manager-contract'

export interface SessionMessagesDeps {
  readonly entries: Map<number, SessionEntry>
  readonly resolveMessageStorePath?: (
    sessionId: number,
    relationship?: EnsureSessionRequest,
  ) => Promise<string>
  readonly resolveLiveBuffer?: (sessionId: number) => SessionStreamBuffer | undefined
  /**
   * 读消息前的本机数据可信性检查：返回一句话表示「这条会话的本地记录属于旧数据」，
   * null 表示可以读。只读（不清理），真正的清理在会话启动的准备阶段。
   */
  readonly messageReadIssue?: (sessionId: number) => Promise<string | null>
  readonly messageStoreBusyTimeoutMs: number
  acquireMessageUser(sessionId: number): () => void
}

export async function messages(
  deps: SessionMessagesDeps,
  params: {
    sessionId: number
    afterSeq?: number
    beforeSeq?: number
    limit: number
  },
): Promise<{ events: unknown[]; nextCursor: number; hasMore: boolean }> {
  const releaseMessageUser = deps.acquireMessageUser(params.sessionId)
  try {
    if (!deps.resolveMessageStorePath)
      throw new RpcError('SessionNotFound', `会话 ${params.sessionId} 不存在或不可用`)
    const entry = deps.entries.get(params.sessionId)
    const relationship = entry
      ? {
          sessionId: entry.sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
        }
      : undefined
    const issue = await deps.messageReadIssue?.(params.sessionId).catch(() => null)
    if (issue) throw new RpcError('MessageStoreNotFound', issue)
    const path = await deps.resolveMessageStorePath(params.sessionId, relationship)
    if (!existsSync(path))
      throw new RpcError('MessageStoreNotFound', `会话 ${params.sessionId} 的消息记录不存在`)
    let reader: SessionMessageReader
    try {
      reader = new SessionMessageReader(params.sessionId, path, deps.messageStoreBusyTimeoutMs)
    } catch (error) {
      if (isSqliteLockError(error))
        throw new RpcError('OutcomeUnknown', '消息存储被占用，操作结果未知', {
          cause: String(error),
        })
      throw new RpcError('InternalError', '打开消息存储失败', { cause: String(error) })
    }
    try {
      const afterSeq = params.afterSeq
      const forward = afterSeq !== undefined
      const page = forward
        ? reader.listNormalizedRange({
            afterSeq,
            beforeSeq: params.beforeSeq,
            limit: params.limit,
          })
        : reader.listNormalizedPage({
            beforeSeq: params.beforeSeq ?? reader.maxSeq() + 1,
            limit: params.limit,
          })
      const events = page.messages.map((message) => {
        const event = sequencedEventToSessionMessageEvent(
          normalizedSessionMessageToSequencedEvent(message as NormalizedSessionMessage),
        )
        if (!event) throw new Error(`normalized message ${message.seq} has no SessionMessageEvent`)
        return event
      })
      return {
        events,
        nextCursor: forward
          ? (page.messages.at(-1)?.seq ?? afterSeq ?? 0)
          : (page.messages.at(0)?.seq ?? params.beforeSeq ?? reader.maxSeq() + 1),
        hasMore: page.hasMore,
      }
    } catch (error) {
      if (error instanceof RpcError) throw error
      if (isSqliteLockError(error))
        throw new RpcError('OutcomeUnknown', '消息存储被占用，操作结果未知', {
          cause: String(error),
        })
      throw new RpcError('InternalError', '读取消息存储失败', { cause: String(error) })
    } finally {
      reader.close()
    }
  } finally {
    releaseMessageUser()
  }
}

export async function openMessageStream(
  deps: SessionMessagesDeps,
  params: { sessionId: number; afterSeq: number },
): Promise<{
  events: AsyncIterable<SessionMessageEvent>
  close(): void
}> {
  const releaseMessageUser = deps.acquireMessageUser(params.sessionId)
  if (!deps.resolveMessageStorePath) {
    releaseMessageUser()
    throw new RpcError('SessionNotFound', `会话 ${params.sessionId} 不存在或不可用`)
  }
  const entry = deps.entries.get(params.sessionId)
  const relationship = entry
    ? {
        sessionId: entry.sessionId,
        taskId: entry.taskId,
        agentId: entry.agentId,
      }
    : undefined
  const issue = await deps.messageReadIssue?.(params.sessionId).catch(() => null)
  if (issue) {
    releaseMessageUser()
    throw new RpcError('MessageStoreNotFound', issue)
  }
  let path: string
  try {
    path = await deps.resolveMessageStorePath(params.sessionId, relationship)
  } catch (error) {
    releaseMessageUser()
    throw error
  }
  if (!existsSync(path)) {
    releaseMessageUser()
    throw new RpcError('MessageStoreNotFound', `会话 ${params.sessionId} 的消息记录不存在`)
  }

  let reader: SessionMessageReader
  try {
    reader = new SessionMessageReader(params.sessionId, path, deps.messageStoreBusyTimeoutMs)
  } catch (error) {
    releaseMessageUser()
    if (isSqliteLockError(error))
      throw new RpcError('OutcomeUnknown', '消息存储被占用，操作结果未知', {
        cause: String(error),
      })
    throw new RpcError('InternalError', '打开消息存储失败', { cause: String(error) })
  }

  const buffer = deps.resolveLiveBuffer?.(params.sessionId)
  const liveQueue: SequencedEvent[] = []
  const output: SessionMessageEvent[] = []
  const waiters: Array<{
    resolve: (value: IteratorResult<SessionMessageEvent>) => void
    reject: (error: unknown) => void
  }> = []
  let replaying = true
  let closed = false
  let lastSentSeq = params.afterSeq
  const push = (event: SessionMessageEvent) => {
    if (closed || event.seq <= lastSentSeq) return
    lastSentSeq = event.seq
    const waiter = waiters.shift()
    if (waiter) waiter.resolve({ done: false, value: event })
    else output.push(event)
  }
  const listener = (event: SequencedEvent) => {
    if (closed || event.seq <= lastSentSeq) return
    if (replaying) {
      if (liveQueue.length >= 1_024) {
        close()
        return
      }
      liveQueue.push(event)
      return
    }
    try {
      const projected = sequencedEventToSessionMessageEvent(event)
      if (projected) push(projected)
    } catch (error) {
      console.error(`[session-message-stream] live serialization failed: ${String(error)}`)
      close()
    }
  }
  const onBufferError = (error: unknown) => {
    if (closed) return
    closed = true
    buffer?.removeListener(listener)
    buffer?.removeErrorListener(onBufferError)
    buffer?.removeCompletionListener(onBufferCompleted)
    reader.close()
    releaseMessageUser()
    for (const waiter of waiters.splice(0)) waiter.reject(error)
  }
  const close = () => {
    if (closed) return
    closed = true
    buffer?.removeListener(listener)
    buffer?.removeErrorListener(onBufferError)
    buffer?.removeCompletionListener(onBufferCompleted)
    reader.close()
    releaseMessageUser()
    for (const waiter of waiters.splice(0)) waiter.resolve({ done: true, value: undefined })
  }
  const onBufferCompleted = () => close()
  if (buffer && !buffer.completed) {
    buffer.addListener(listener)
    buffer.addErrorListener(onBufferError)
    buffer.addCompletionListener(onBufferCompleted)
  }
  try {
    const replay = reader.listAfter(params.afterSeq, reader.maxSeq())
    for (const message of replay) {
      let sequenced: SequencedEvent | undefined
      if (message.kind === 'normalized') {
        sequenced = normalizedSessionMessageToSequencedEvent(message as NormalizedSessionMessage)
      } else if (message.contentType === 'control_fact') {
        sequenced = {
          sessionId: message.sessionId,
          seq: message.seq,
          timestamp: message.createdAt,
          event: {
            kind: 'control_fact',
            data: ControlFactSchema.parse(message.content),
          },
        }
      }
      if (!sequenced) continue
      const event = sequencedEventToSessionMessageEvent(sequenced)
      // fail-closed 投影：无法映射成 client 事件的 fact（终态事实、未知 fact 类型）直接跳过，
      // 它仍然留在 store 里作为 durable 事实。
      if (!event) continue
      push(event)
    }
    liveQueue.sort((a, b) => a.seq - b.seq)
    for (const event of liveQueue) {
      const projected = sequencedEventToSessionMessageEvent(event)
      if (projected) push(projected)
    }
    replaying = false
    if (!buffer || buffer.completed) close()
  } catch (error) {
    close()
    if (isSqliteLockError(error))
      throw new RpcError('OutcomeUnknown', '消息存储被占用，操作结果未知', {
        cause: String(error),
      })
    throw new RpcError('InternalError', '读取消息存储失败', { cause: String(error) })
  }

  return {
    events: {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            const event = output.shift()
            if (event) return Promise.resolve({ done: false as const, value: event })
            if (closed)
              return Promise.resolve({
                done: true as const,
                value: undefined,
              })
            return new Promise<IteratorResult<SessionMessageEvent>>((resolve, reject) =>
              waiters.push({ resolve, reject }),
            )
          },
          return: async () => {
            close()
            return { done: true as const, value: undefined }
          },
        }
      },
    },
    close,
  }
}

function isSqliteLockError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = 'code' in error ? String(error.code) : ''
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
}
