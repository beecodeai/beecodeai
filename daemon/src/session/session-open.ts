/**
 * 会话的打开与启动。
 *
 * 占位 entry、turnQueue 挂载、openSession/openWorkerSession、startSession 与 worker 提交水位投影
 * 都在这里；entry 表、buffer、idle 定时器仍由 SessionRegistry 持有，通过 deps 传入。
 */

import { RpcError } from '../errors'
import { sessionStorePath } from '../services/task-paths'
import type { SessionStreamBufferManager } from './buffer'
import type { IdleTimerManager } from './idle-timer'
import { SessionMessageReader, SessionMessageWriter } from './message-store/sqlite-store'
import {
  attachMessageProjection,
  type BufferSinkCleanup,
  createBufferSink,
  createLongLivedSession,
} from './sink-factory'
import { type QueuedTaskEvent, TurnQueue } from './turn-queue'
import type {
  OpenSessionArgs,
  OpenWorkerSessionArgs,
  SessionEntry,
  SessionEntryStatus,
} from './types'

export interface SessionOpenDeps {
  readonly entries: Map<number, SessionEntry>
  readonly buffers: SessionStreamBufferManager
  readonly idleTimers: IdleTimerManager
  now(): number
  scheduleIdleCheck(sessionId: number): void
  cancelPromptDriver(sessionId: number): void
  releaseMessageResources(entry: SessionEntry): void
  makeSinkCleanup(): BufferSinkCleanup
  publishStatus(sessionId: number, status: SessionEntryStatus): void
  isManagedWorker(entry: SessionEntry): boolean
  failMessageStream(entry: SessionEntry, error: unknown): void
  requireEntry(sessionId: number): SessionEntry
}

export function registerPlaceholder(
  deps: SessionOpenDeps,
  sessionId: number,
  identity: { taskId: number; agentId: number; runtimeType: string },
): SessionEntry {
  if (deps.entries.has(sessionId)) {
    throw new RpcError('InvalidParams', `会话 ${sessionId} 已存在`)
  }
  const buffer = deps.buffers.create(sessionId)
  const entry: SessionEntry = {
    sessionId,
    agentId: identity.agentId,
    taskId: identity.taskId,
    runtimeType: identity.runtimeType,
    session: null as never,
    turnQueue: null as never,
    buffer,
    status: 'preparing',
    turnActive: false,
    subagentActive: false,
    jobActive: false,
    lastActiveAt: deps.now(),
    lastRuntimeOutputAt: 0,
    runtimeOutputCount: 0,
    batchesDrained: 0,
  }
  deps.entries.set(sessionId, entry)
  deps.scheduleIdleCheck(sessionId)
  return entry
}

export function attachTurnQueue(
  deps: SessionOpenDeps,
  sessionId: number,
): TurnQueue<QueuedTaskEvent> {
  const entry = deps.entries.get(sessionId)
  if (!entry) {
    throw new RpcError('SessionNotFound', `会话 ${sessionId} 不存在`)
  }
  if (entry.turnQueue) {
    throw new RpcError('InvalidParams', `会话 ${sessionId} 的输入队列已挂载`)
  }
  const turnQueue = new TurnQueue<QueuedTaskEvent>()
  entry.turnQueue = turnQueue
  return turnQueue
}

export function discardOpeningSession(deps: SessionOpenDeps, sessionId: number): void {
  const entry = deps.entries.get(sessionId)
  if (!entry) return
  if (entry.status !== 'preparing' && entry.status !== 'opening') {
    throw new RpcError('InvalidParams', `会话 ${sessionId} 已处于活动状态`)
  }
  deps.idleTimers.cancel(sessionId)
  deps.cancelPromptDriver(sessionId)
  entry.turnQueue?.close()
  deps.releaseMessageResources(entry)
  entry.buffer.markCompleted()
  deps.entries.delete(sessionId)
  deps.buffers.remove(sessionId)
}

export function discardWorkerSetupSession(deps: SessionOpenDeps, sessionId: number): void {
  const entry = deps.entries.get(sessionId)
  if (!entry) return
  if (!deps.isManagedWorker(entry)) {
    throw new RpcError('InvalidParams', `会话 ${sessionId} 不是受管的 Worker 会话`)
  }
  deps.idleTimers.cancel(sessionId)
  deps.cancelPromptDriver(sessionId)
  entry.turnQueue?.close()
  deps.releaseMessageResources(entry)
  entry.buffer.markCompleted()
  deps.entries.delete(sessionId)
  deps.buffers.remove(sessionId)
}

export function openSession(deps: SessionOpenDeps, args: OpenSessionArgs): SessionEntry {
  const existing = deps.entries.get(args.sessionId)
  // 如果有占位 entry（status 为 preparing / opening / turn_running），复用它。
  // turnQueue 必须已由 attachTurnQueue 挂载 —— startSession 会断言，未挂载则抛错。
  // turn_running 状态：SDK 在 runtime.createSession 期间已开始消费 prompt（reopen 场景竞态）。
  if (
    existing &&
    (existing.status === 'preparing' ||
      existing.status === 'opening' ||
      existing.status === 'turn_running')
  ) {
    existing.agentId = args.agentId
    existing.taskId = args.taskId
    existing.runtimeType = args.runtimeType ?? ''
    return startSession(deps, existing, args)
  } else if (existing) {
    if (existing.status === 'closing') {
      throw new RpcError('InvalidParams', `会话 ${args.sessionId} 正在关闭`)
    }
    throw new RpcError('InvalidParams', `会话 ${args.sessionId} 已存在`)
  }

  // 新建路径：先创建 preparing entry，再用 attachTurnQueue（统一入口）挂载 turnQueue，
  // 最后 startSession。不直接 new TurnQueue —— 保证 turnQueue 创建/挂载只有一个入口。
  const buffer = deps.buffers.create(args.sessionId)
  const entry: SessionEntry = {
    sessionId: args.sessionId,
    agentId: args.agentId,
    taskId: args.taskId,
    runtimeType: args.runtimeType ?? '',
    session: null as never,
    turnQueue: null as never,
    buffer,
    status: 'preparing',
    turnActive: false,
    subagentActive: false,
    jobActive: false,
    lastActiveAt: deps.now(),
    lastRuntimeOutputAt: 0,
    runtimeOutputCount: 0,
    batchesDrained: 0,
  }
  deps.entries.set(args.sessionId, entry)
  attachTurnQueue(deps, args.sessionId)
  return startSession(deps, entry, args)
}

export function openWorkerSession(
  deps: SessionOpenDeps,
  args: OpenWorkerSessionArgs,
): SessionEntry {
  const entry = deps.entries.get(args.sessionId)
  if (!entry) {
    throw new RpcError('SessionNotFound', `会话 ${args.sessionId} 不存在`)
  }
  if (entry.status !== 'preparing' && entry.status !== 'opening') {
    throw new RpcError('InvalidParams', `会话 ${args.sessionId} 已处于活动状态`)
  }
  if (!entry.turnQueue) {
    throw new RpcError('InvalidParams', `会话 ${entry.sessionId} 的输入队列未挂载`)
  }
  if (entry.messageWriter || entry.messageReader || entry.projector) {
    throw new RpcError('InvalidParams', `会话 ${entry.sessionId} 的消息资源已打开`)
  }

  entry.agentId = args.agentId
  entry.taskId = args.taskId
  entry.runtimeType = args.runtimeType
  entry.managedWorker = true
  entry.workerInstanceId = args.workerInstanceId
  entry.session = args.runtimeSession
  entry.messageStorePath = args.messageStorePath
  try {
    entry.messageReader = new SessionMessageReader(entry.sessionId, args.messageStorePath)
    entry.compactionCount = entry.messageReader.countCompactions()
    attachMessageProjection(entry, deps.makeSinkCleanup())
  } catch (error) {
    try {
      entry.messageReader?.close()
    } finally {
      entry.messageReader = undefined
      entry.messageStorePath = undefined
    }
    throw error
  }
  entry.status = 'idle'
  deps.scheduleIdleCheck(entry.sessionId)
  deps.publishStatus(entry.sessionId, entry.status)
  return entry
}

export function projectWorkerMessages(
  deps: SessionOpenDeps,
  sessionId: number,
  committedThrough: number,
): void {
  const entry = deps.requireEntry(sessionId)
  if (!deps.isManagedWorker(entry) || !entry.projector || entry.messageWriter) {
    throw new RpcError('InvalidParams', `会话 ${sessionId} 不是受管的 Worker 会话`)
  }
  try {
    entry.projector.projectThrough(committedThrough)
  } catch (error) {
    deps.failMessageStream(entry, error)
    console.error(`[session-registry] message projection failed for ${sessionId}:`, error)
    throw new RpcError(
      'MessageProjectionFailed',
      `会话 ${sessionId} 的消息投影失败：${error instanceof Error ? error.message : String(error)}`,
      { sessionId, committedThrough },
    )
  }
}

export function startSession(
  deps: SessionOpenDeps,
  entry: SessionEntry,
  args: OpenSessionArgs,
): SessionEntry {
  if (!entry.turnQueue) {
    throw new RpcError('InvalidParams', `会话 ${entry.sessionId} 的输入队列未挂载`)
  }
  // 创建 per-session message store
  if (entry.taskId && !entry.messageWriter) {
    const storePath = sessionStorePath(entry.taskId, entry.sessionId)
    const writer = new SessionMessageWriter(entry.sessionId, storePath)
    try {
      entry.messageReader = new SessionMessageReader(entry.sessionId, storePath)
      entry.messageWriter = writer
      entry.messageStorePath = storePath
      // 压缩计数以 store 为准重建（daemon 重启/resume 后不丢）。
      entry.compactionCount = entry.messageReader.countCompactions()
    } catch (error) {
      writer.close()
      throw error
    }
  }

  const sink = createBufferSink(entry, deps.makeSinkCleanup())
  const session = createLongLivedSession(
    { sessionId: args.sessionId, runtimeSession: args.runtimeSession! },
    sink,
  )
  entry.session = session
  // 如果 Runtime 在 createSession 期间已经宣告 turn 开始（reopen 竞态），不要覆盖为 idle。
  if (entry.status !== 'turn_running') {
    entry.status = 'idle'
  }
  deps.scheduleIdleCheck(args.sessionId)
  deps.publishStatus(args.sessionId, entry.status)
  return entry
}
