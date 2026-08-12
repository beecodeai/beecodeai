/**
 * WebSocket stream 处理 — v4.3 三类事件模型
 *
 * 帧分类（按是否有序列号）：
 *  - 全局通知（无序列号）：通过 global-event 帧广播给所有 WS 连接
 *    GlobalStreamEvent = task.created | session.created | session.updated
 *  - Task Events（task_events.id）：通过 task-event 帧 per-task 订阅推送
 *  - Session Messages（seq）：通过 session-event 帧 per-session 订阅推送（v4.3 store-based）
 *
 * 入站帧 (RPC 化):
 *  - subscribe {type, requestId, sessionId, lastSeq?}
 *    → subscribe-response {type, requestId, ok:true, result:{status}}
 *      或 {type, requestId, ok:false, error:{code, message}}
 *  - unsubscribe {type, requestId, sessionId}
 *    → unsubscribe-response {type, requestId, ok:true}
 *  - subscribe-task {type, requestId, taskId, lastEventId?}     [v4.3 新增]
 *    → subscribe-task-response {type, requestId, ok, result | error}
 *  - unsubscribe-task {type, requestId, taskId}                  [v4.3 新增]
 *    → unsubscribe-task-response {type, requestId, ok:true}
 *  - ping → pong
 *
 * 出站帧：
 *  - { type: 'global-event', event: GlobalStreamEvent }
 *  - { type: 'task-event', event: TaskEvent }    （per-task）
 *  - { type: 'session-event', event: StreamEvent }  （per-session，已有）
 *  - { type: 'pong' }
 *  - { type: 'subscribe-response' | 'subscribe-task-response' | ... }
 */

import type { IncomingMessage } from 'node:http'
import { WebSocket } from 'ws'
import { getDatabase } from '../db/database'
import { getSession } from '../db/sessions'
import { getTask } from '../db/tasks'
import type { TaskEvent } from '../schemas/task-events'
import { WsStreamFrameSchema } from '../schemas/wire-inbound/ws-stream'
import type { SessionRowOut } from '../schemas/wire-outbound/sessions'
import type { TaskRowOut } from '../schemas/wire-outbound/tasks'
import type { SequencedEvent, SessionStreamBuffer } from '../session/buffer'
import { normalizedSessionMessageToSequencedEvent } from '../session/normalized-message-event'
import type { SessionEntryStatus, SessionRegistry } from '../session/registry'
import { sequencedEventToStreamEvent } from '../stream-event-serializer'
import { getFirstTaskEventId, listTaskEventsForWire } from './task-event'

// ─── 全局通知事件类型（v4.3） ────────────────────────────────────────

export interface TaskCreatedEvent {
  type: 'task.created'
  task: TaskRowOut
}

export interface SessionCreatedEvent {
  type: 'session.created'
  session: SessionRowOut
}

export interface SessionUpdatedEvent {
  type: 'session.updated'
  session: SessionRowOut
}

export interface TaskUpdatedEvent {
  type: 'task.updated'
  task: TaskRowOut
}

/**
 * 全局通知事件（无序列号，不持久化，丢失后拉快照恢复）
 *
 * 仅用于「资源进入/离开 list」级别的信号：
 *  - task.created: 新 task 创建
 *  - task.updated: task 元数据更新（title/description/recurring 等）
 *  - session.created: 新 session 创建
 *  - session.updated: session 任何字段变化（status/opened/ended_at 等）
 */
export type GlobalStreamEvent =
  | TaskCreatedEvent
  | TaskUpdatedEvent
  | SessionCreatedEvent
  | SessionUpdatedEvent

// ─── 全局广播 listeners ──────────────────────────────────────────────

type GlobalEventListener = (event: GlobalStreamEvent) => void

const broadcastListeners = new Set<GlobalEventListener>()

/** 向所有已连接的 WS 客户端广播全局通知 */
export function broadcastToAll(event: GlobalStreamEvent): void {
  for (const listener of broadcastListeners) {
    try {
      listener(event)
    } catch {
      // 忽略单个 listener 错误
    }
  }
}

// ─── per-task 订阅 listeners ────────────────────────────────────────

type TaskEventListener = (event: TaskEvent) => void

/** taskId → 订阅了该 task 的 listener 集合 */
const taskEventListeners = new Map<string, Set<TaskEventListener>>()

/** 注册 per-task listener */
export function registerTaskEventListener(taskId: string, listener: TaskEventListener): void {
  let set = taskEventListeners.get(taskId)
  if (!set) {
    set = new Set()
    taskEventListeners.set(taskId, set)
  }
  set.add(listener)
}

/** 注销 per-task listener */
export function unregisterTaskEventListener(taskId: string, listener: TaskEventListener): void {
  taskEventListeners.get(taskId)?.delete(listener)
}

/** per-task 推送给所有订阅了该 task 的客户端 */
export function broadcastToTaskSubscribers(taskId: string, event: TaskEvent): void {
  const listeners = taskEventListeners.get(taskId)
  if (!listeners) return
  for (const listener of listeners) {
    try {
      listener(event)
    } catch {
      // 忽略单个 listener 错误
    }
  }
}

// ─── per-session 订阅类型 ────────────────────────────────────────────

interface Subscription {
  buffer: SessionStreamBuffer
  listener: (event: SequencedEvent) => void
}

interface TaskSubscription {
  taskId: string
  listener: TaskEventListener
}

// ─── WS 处理 ────────────────────────────────────────────────────────

export function handleStreamWebSocket(
  ws: WebSocket,
  req: IncomingMessage,
  registry: SessionRegistry,
): void {
  const clientIp = req.socket.remoteAddress
  console.log(`[stream-ws] client connected from ${clientIp}`)

  /** 当前 WS 已订阅的 (sessionId → 监听上下文)；支持单连接多 session */
  const subscriptions = new Map<string, Subscription>()
  /** 当前 WS 已订阅的 (taskId → 监听上下文)；支持单连接多 task */
  const taskSubscriptions = new Map<string, TaskSubscription>()

  // 注册全局通知 listener（global-event 帧）
  const globalListener: GlobalEventListener = (event) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'global-event', event }))
    }
  }
  broadcastListeners.add(globalListener)

  ws.on('message', (raw) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw.toString())
    } catch {
      console.warn('[stream-ws] failed to parse client message')
      return
    }

    const result = WsStreamFrameSchema.safeParse(parsed)
    if (!result.success) {
      console.warn('[stream-ws] ignored invalid frame')
      return
    }

    const msg = result.data
    if (msg.type === 'subscribe') {
      void handleSubscribe(
        ws,
        registry,
        msg.requestId,
        msg.sessionId,
        msg.lastSeq,
        subscriptions,
      ).catch((err) => {
        console.error('[stream-ws] subscribe handler error:', err)
      })
    } else if (msg.type === 'unsubscribe') {
      handleUnsubscribe(ws, msg.requestId, msg.sessionId, subscriptions)
    } else if (msg.type === 'subscribe-task') {
      void handleSubscribeTask(
        ws,
        msg.requestId,
        msg.taskId,
        msg.lastEventId ?? 0,
        taskSubscriptions,
      ).catch((err) => {
        console.error('[stream-ws] subscribe-task handler error:', err)
      })
    } else if (msg.type === 'unsubscribe-task') {
      handleUnsubscribeTask(ws, msg.requestId, msg.taskId, taskSubscriptions)
    } else if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }))
    }
  })

  ws.on('close', () => {
    console.log(`[stream-ws] client disconnected from ${clientIp}`)
    broadcastListeners.delete(globalListener)
    for (const sub of subscriptions.values()) {
      sub.buffer.removeListener(sub.listener)
    }
    subscriptions.clear()
    for (const sub of taskSubscriptions.values()) {
      unregisterTaskEventListener(sub.taskId, sub.listener)
    }
    taskSubscriptions.clear()
  })
}

// ─── per-session 订阅 ────────────────────────────────────────────────

async function handleSubscribe(
  ws: WebSocket,
  registry: SessionRegistry,
  requestId: string,
  sessionId: string,
  lastSeq: number | undefined,
  subscriptions: Map<string, Subscription>,
): Promise<void> {
  const db = getDatabase()
  const session = getSession(db, sessionId)
  if (!session) {
    ws.send(
      JSON.stringify({
        type: 'subscribe-response',
        requestId,
        ok: false,
        error: { code: 'SessionNotFound', message: `Session not found: ${sessionId}` },
      }),
    )
    return
  }

  const effectiveLastSeq = lastSeq ?? 0
  const entry = registry.get(sessionId)

  console.log(
    `[stream-ws] subscribe: requestId=${requestId} sessionId=${sessionId} lastSeq=${lastSeq ?? '-'} hasEntry=${!!entry}`,
  )

  // ── subscribe-first：先挂 listener，再读 store replay，再 flush ──

  // Stage 1: 如果有 live entry，先挂 listener 进 queue
  const bufferedLiveEvents: SequencedEvent[] = []
  let liveListener: ((event: SequencedEvent) => void) | null = null
  const buffer = entry?.buffer

  if (buffer && !buffer.completed) {
    liveListener = (event: SequencedEvent) => {
      bufferedLiveEvents.push(event)
    }
    buffer.addListener(liveListener)
  }

  // Stage 2: 读 store replay。无 live entry 时从 disk 打开 store
  const replayMessages: SequencedEvent[] = []
  let replayError: string | undefined
  let replayCause: unknown
  let store = entry?.messageReader
  let transientReader:
    | import('../session/message-store/sqlite-store').SessionMessageReader
    | undefined

  // 无 live entry 但 DB session 存在：从 disk 打开 store 读取
  if (!store && session.task_id) {
    try {
      const { join } = await import('node:path')
      const { existsSync } = await import('node:fs')
      const { taskSessionsDir } = await import('../services/task-paths')
      const { SessionMessageReader } = await import('../session/message-store/sqlite-store')
      const storePath = join(taskSessionsDir(session.task_id), `${sessionId}.sqlite`)
      if (existsSync(storePath)) {
        transientReader = new SessionMessageReader(sessionId, storePath)
        store = transientReader
      }
    } catch (err) {
      replayCause = err
      replayError = err instanceof Error ? err.message : String(err)
      console.error(`[stream-ws] failed to open store for replay ${sessionId}:`, err)
    }
  }

  try {
    if (store) {
      const msgs = store.listNormalizedAfter(effectiveLastSeq)
      for (const msg of msgs) {
        replayMessages.push(normalizedSessionMessageToSequencedEvent(msg))
      }
    }
  } catch (err) {
    replayCause = err
    replayError = err instanceof Error ? err.message : String(err)
    console.error(`[stream-ws] store replay failed for ${sessionId}:`, err)
  } finally {
    try {
      transientReader?.close()
    } catch (err) {
      replayCause ??= err
      replayError ??= err instanceof Error ? err.message : String(err)
      console.error(`[stream-ws] failed to close replay reader for ${sessionId}:`, err)
    }
  }

  if (replayError) {
    if (liveListener && buffer) buffer.removeListener(liveListener)
    if (entry && store === entry.messageReader) {
      registry.failMessageStore(sessionId, replayCause ?? new Error(replayError))
    }
    ws.send(
      JSON.stringify({
        type: 'subscribe-response',
        requestId,
        ok: false,
        error: { code: 'InternalError', message: `Failed to read message store: ${replayError}` },
      }),
    )
    return
  }

  // 发送 subscribe-response.ok
  const status: string = buffer ? subscribedStatusFor(entry!.status) : store ? 'ended' : 'idle'
  ws.send(
    JSON.stringify({
      type: 'subscribe-response',
      requestId,
      ok: true,
      result: { status },
    }),
  )

  // Stage 3: flush replay + live queue，seq 去重
  const sentSeqs = new Set<number>()

  for (const event of replayMessages) {
    sentSeqs.add(event.seq)
    sendStreamEvent(ws, event)
  }

  for (const event of bufferedLiveEvents) {
    if (!sentSeqs.has(event.seq)) {
      sentSeqs.add(event.seq)
      sendStreamEvent(ws, event)
    }
  }

  // Stage 4: remove queue listener, switch to direct broadcast
  if (liveListener && buffer) {
    buffer.removeListener(liveListener)
  }

  // No live entry or buffer completed → replay only
  if (!buffer || buffer.completed) {
    return
  }

  // Switch to direct listener for live events
  const directListener = (event: SequencedEvent) => {
    if (ws.readyState === WebSocket.OPEN) {
      sendStreamEvent(ws, event)
    }
  }
  buffer.addListener(directListener)
  subscriptions.set(sessionId, { buffer, listener: directListener })
}

function handleUnsubscribe(
  ws: WebSocket,
  requestId: string,
  sessionId: string,
  subscriptions: Map<string, Subscription>,
): void {
  const sub = subscriptions.get(sessionId)
  if (sub) {
    sub.buffer.removeListener(sub.listener)
    subscriptions.delete(sessionId)
  }
  ws.send(
    JSON.stringify({
      type: 'unsubscribe-response',
      requestId,
      ok: true,
    }),
  )
  console.log(`[stream-ws] unsubscribe: sessionId=${sessionId}`)
}

function sendStreamEvent(ws: WebSocket, event: SequencedEvent): void {
  const streamEvent = sequencedEventToStreamEvent(event)
  if (streamEvent === null) return
  ws.send(JSON.stringify({ type: 'session-event', event: streamEvent }))
}

/** 把 registry 的 SessionEntryStatus 映射到协议 subscribed status */
function subscribedStatusFor(
  status: SessionEntryStatus,
): 'preparing' | 'opening' | 'idle' | 'turn-running' | 'turn-error' | 'closing' {
  return status
}

// ─── per-task 订阅 ──────────────────────────────────────────────────

async function handleSubscribeTask(
  ws: WebSocket,
  requestId: string,
  taskId: string,
  lastEventId: number,
  taskSubscriptions: Map<string, TaskSubscription>,
): Promise<void> {
  const db = getDatabase()

  // 1. 验证 task 存在
  const task = getTask(db, taskId)
  if (!task) {
    ws.send(
      JSON.stringify({
        type: 'subscribe-task-response',
        requestId,
        ok: false,
        error: { code: 'TaskNotFound', message: `Task not found: ${taskId}` },
      }),
    )
    return
  }

  // 2. 查询 firstAvailableEventId（task_events 表中该 task 的最小 id，或 0）
  const firstAvailableEventId = getFirstTaskEventId(db, taskId)

  // 3. 回应
  ws.send(
    JSON.stringify({
      type: 'subscribe-task-response',
      requestId,
      ok: true,
      result: { firstAvailableEventId },
    }),
  )

  // 4. Register before awaiting wire enrichment. Events committed while the
  // replay is being enriched are buffered, then sent after the replay in ID
  // order. This prevents a later live event overtaking an earlier replayed one.
  const existing = taskSubscriptions.get(taskId)
  if (existing) {
    unregisterTaskEventListener(taskId, existing.listener)
  }
  const bufferedLiveEvents: TaskEvent[] = []
  let replaying = true
  const listener: TaskEventListener = (event) => {
    if (replaying) {
      bufferedLiveEvents.push(event)
      return
    }
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'task-event', event }))
    }
  }
  registerTaskEventListener(taskId, listener)
  taskSubscriptions.set(taskId, { taskId, listener })

  const events = await listTaskEventsForWire(taskId, lastEventId)
  // The subscription may have been cancelled or replaced while enrichment ran.
  if (taskSubscriptions.get(taskId)?.listener !== listener) return

  const replayedIds = new Set(events.map((event) => event.id))
  if (ws.readyState === WebSocket.OPEN) {
    for (const event of events) {
      ws.send(JSON.stringify({ type: 'task-event', event }))
    }
    for (const event of bufferedLiveEvents) {
      if (!replayedIds.has(event.id)) {
        ws.send(JSON.stringify({ type: 'task-event', event }))
      }
    }
  }
  replaying = false

  console.log(
    `[stream-ws] subscribe-task: requestId=${requestId} taskId=${taskId} lastEventId=${lastEventId} firstAvailableEventId=${firstAvailableEventId} replayed=${events.length}`,
  )
}

function handleUnsubscribeTask(
  ws: WebSocket,
  requestId: string,
  taskId: string,
  taskSubscriptions: Map<string, TaskSubscription>,
): void {
  const sub = taskSubscriptions.get(taskId)
  if (sub) {
    unregisterTaskEventListener(taskId, sub.listener)
    taskSubscriptions.delete(taskId)
  }
  ws.send(
    JSON.stringify({
      type: 'unsubscribe-task-response',
      requestId,
      ok: true,
    }),
  )
  console.log(`[stream-ws] unsubscribe-task: taskId=${taskId}`)
}
