/**
 * WebSocket stream 处理 — v4.3 三类事件模型
 *
 * 帧分类（按是否有序列号）：
 *  - 全局通知（无序列号）：通过 global-event 帧广播给所有 WS 连接
 *    GlobalStreamEvent = task.created | session.created | session.updated
 *  - Task Events（task_events.id）：通过 task-event 帧 per-task 订阅推送
 *  - Session Messages（UUID）：通过 session-event 帧 per-session 订阅推送（已有）
 *
 * 入站帧 (RPC 化):
 *  - subscribe {type, requestId, sessionId, lastUUID?}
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
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk'
import { WebSocket } from 'ws'
import { getDatabase } from '../db/database'
import { getSession } from '../db/sessions'
import { getTask } from '../db/tasks'
import type { TaskEvent } from '../schemas/task-events'
import { WsStreamFrameSchema } from '../schemas/wire-inbound/ws-stream'
import type { SessionRowOut } from '../schemas/wire-outbound/sessions'
import type { TaskRowOut } from '../schemas/wire-outbound/tasks'
import type { SequencedEvent, SessionStreamBuffer } from '../session/buffer'
import type { SessionEntryStatus, SessionRegistry } from '../session/registry'
import { injectSubagentMessages } from '../session/subagent-injector'
import { sequencedEventToStreamEvent } from '../stream-event-serializer'
import { getFirstTaskEventId, listTaskEvents } from './task-event'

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
        msg.lastUUID,
        subscriptions,
      ).catch((err) => {
        console.error('[stream-ws] subscribe handler error:', err)
      })
    } else if (msg.type === 'unsubscribe') {
      handleUnsubscribe(ws, msg.requestId, msg.sessionId, subscriptions)
    } else if (msg.type === 'subscribe-task') {
      handleSubscribeTask(ws, msg.requestId, msg.taskId, msg.lastEventId ?? 0, taskSubscriptions)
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
  lastUUID: string | undefined,
  subscriptions: Map<string, Subscription>,
): Promise<void> {
  const entry = registry.get(sessionId)
  if (!entry) {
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
  const buffer = entry.buffer

  // 用 UUID 定位：buffer hit → 同步快路径；miss → async 查持久化存储
  let effectiveLastSeq = -1
  if (lastUUID) {
    const seq = buffer.findSeqByUUID(lastUUID)
    if (seq !== -1) {
      effectiveLastSeq = seq // 快路径：buffer 命中，O(1)
    } else {
      effectiveLastSeq = await resolveFromPersist(buffer, sessionId, lastUUID)
    }
  }

  console.log(
    `[stream-ws] subscribe: requestId=${requestId} sessionId=${sessionId} lastUUID=${lastUUID ?? '-'} effectiveLastSeq=${effectiveLastSeq}`,
  )

  // 发送 subscribe-response.ok
  ws.send(
    JSON.stringify({
      type: 'subscribe-response',
      requestId,
      ok: true,
      result: { status: subscribedStatusFor(entry.status) },
    }),
  )

  const initialRead = buffer.getAfterSeq(effectiveLastSeq)

  // 如果 buffer 已完成，重放后不挂 listener
  if (buffer.completed) {
    for (const event of initialRead) {
      sendStreamEvent(ws, event)
    }
    return
  }

  // 先注册实时推送监听器，避免重放与监听之间漏事件
  let replayedSeqs = new Set<number>()
  const listener = (event: SequencedEvent) => {
    if (ws.readyState === WebSocket.OPEN && !replayedSeqs.has(event.seq)) {
      sendStreamEvent(ws, event)
    }
  }
  buffer.addListener(listener)
  subscriptions.set(sessionId, { buffer, listener })

  // 分批重放
  const BATCH_SIZE = 1000
  for (let i = 0; i < initialRead.length; i += BATCH_SIZE) {
    const batch = initialRead.slice(i, i + BATCH_SIZE)
    for (const event of batch) {
      replayedSeqs.add(event.seq)
      sendStreamEvent(ws, event)
    }
  }
  replayedSeqs = new Set()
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

/**
 * buffer miss 时从持久化存储定位 UUID 并回填 buffer。
 *
 * 第一性原理：客户端传入的 lastUUID 一定在后端。
 * 用和 HTTP getMessages 完全相同的数据源（主 transcript + subagent transcript），
 * 一定能找到 UUID。
 */
async function resolveFromPersist(
  buffer: SessionStreamBuffer,
  sessionId: string,
  lastUUID: string,
): Promise<number> {
  try {
    const db = getDatabase()
    const session = getSession(db, sessionId)
    const workdir = session?.workdir

    const rawMessages = await getSessionMessages(sessionId, { dir: workdir })
    const messages = await injectSubagentMessages(sessionId, rawMessages)

    let foundIdx = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      if ((messages[i] as Record<string, unknown>).uuid === lastUUID) {
        foundIdx = i
        break
      }
    }

    if (foundIdx >= 0) {
      // 回填 foundIdx 及之后的消息（含 lastUUID 本身，否则 findSeqByUUID 永远 miss）
      for (let i = foundIdx; i < messages.length; i++) {
        const msg = messages[i] as Record<string, unknown>
        const msgUuid = msg.uuid as string | undefined
        if (!msgUuid || buffer.findSeqByUUID(msgUuid) === -1) {
          buffer.append({ kind: 'sdk', data: msg as SDKMessage })
        }
      }
      const seq = buffer.findSeqByUUID(lastUUID)
      if (seq !== -1) return seq
    }
  } catch (err) {
    console.error(
      `[stream-ws] resolveFromPersist failed for ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    )
  }
  return -1
}

// ─── per-task 订阅 ──────────────────────────────────────────────────

function handleSubscribeTask(
  ws: WebSocket,
  requestId: string,
  taskId: string,
  lastEventId: number,
  taskSubscriptions: Map<string, TaskSubscription>,
): void {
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

  // 4. 重放 id > lastEventId 的事件
  const events = listTaskEvents(taskId, lastEventId)
  for (const event of events) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'task-event', event }))
    }
  }

  console.log(
    `[stream-ws] subscribe-task: requestId=${requestId} taskId=${taskId} lastEventId=${lastEventId} firstAvailableEventId=${firstAvailableEventId} replayed=${events.length}`,
  )

  // 5. 注册 listener（实时推送）— 先清理旧 listener 防止泄漏
  const existing = taskSubscriptions.get(taskId)
  if (existing) {
    unregisterTaskEventListener(taskId, existing.listener)
  }
  const listener: TaskEventListener = (event) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'task-event', event }))
    }
  }
  registerTaskEventListener(taskId, listener)
  taskSubscriptions.set(taskId, { taskId, listener })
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
