import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import type { ServerDependencies } from './dependencies.js'

const inbound = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('subscribe'),
      requestId: z.string().min(1),
      sessionId: z.string().min(1),
      lastSeq: z.number().int().safe().min(0).default(0),
    })
    .strict(),
  z
    .object({
      type: z.literal('unsubscribe'),
      requestId: z.string().min(1),
      sessionId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      type: z.literal('subscribe-task'),
      requestId: z.string().min(1),
      taskId: z.string().min(1),
      lastEventId: z.number().int().safe().min(0).default(0),
    })
    .strict(),
  z
    .object({
      type: z.literal('unsubscribe-task'),
      requestId: z.string().min(1),
      taskId: z.string().min(1),
    })
    .strict(),
  z.object({ type: z.literal('ping') }).strict(),
])
const streamEvent = z.discriminatedUnion('type', [
  z.object({
    sessionId: z.string(),
    seq: z.number().int().safe().positive(),
    type: z.literal('SDKMessage'),
    data: z.unknown(),
  }),
  z.object({
    sessionId: z.string(),
    seq: z.number().int().safe().positive(),
    type: z.literal('SessionTerminated'),
    data: z.object({
      reason: z.enum(['dead', 'closed']),
      error: z.object({ code: z.string(), message: z.string() }).optional(),
    }),
  }),
  z.object({
    sessionId: z.string(),
    seq: z.number().int().safe().positive(),
    type: z.literal('UserPrompt'),
    data: z.object({ text: z.string() }),
  }),
])
type Subscription = { controller: AbortController; done: Promise<void> }
type TaskSubscription = { cancel: () => void; generation: object }
const errorFrame = (type: string, requestId: string, code: string, message: string) => ({
  type,
  requestId,
  ok: false,
  error: { code, message },
})
function send(ws: WebSocket, value: unknown) {
  return new Promise<void>((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) return reject(new Error('WebSocketClosed'))
    ws.send(JSON.stringify(value), (error) => (error ? reject(error) : resolve()))
  })
}
function wireTaskEvent(row: Record<string, unknown>) {
  const payload = JSON.parse(String(row.payload ?? '{}')) as object
  return { ...row, ...payload, payload: undefined }
}
class SseParser {
  private decoder = new TextDecoder('utf-8', { fatal: true })
  private text = ''
  push(chunk: Uint8Array, final = false) {
    this.text += this.decoder.decode(chunk, { stream: !final })
    const out: string[] = []
    while (true) {
      const m = /\r?\n\r?\n/.exec(this.text)
      if (!m || m.index === undefined) break
      out.push(this.text.slice(0, m.index))
      this.text = this.text.slice(m.index + m[0].length)
    }
    if (final && this.text.trim()) throw new Error('IncompleteSseEvent')
    return out
  }
}
function parseBlock(block: string) {
  let id: string | undefined, event: string | undefined
  const data: string[] = []
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    const i = line.indexOf(':')
    const field = i < 0 ? line : line.slice(0, i)
    let value = i < 0 ? '' : line.slice(i + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'id') id = value
    else if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  if (!id || event !== 'session-message' || data.length === 0) throw new Error('InvalidSseEvent')
  return { id, data: data.join('\n') }
}
function daemonError(error: unknown) {
  if (error instanceof DOMException && error.name === 'TimeoutError')
    return ['DaemonTimeout', 'Daemon request timed out'] as const
  return ['ComputerOffline', 'Daemon is unreachable'] as const
}
async function openRelay(
  ws: WebSocket,
  deps: ServerDependencies,
  sessionId: string,
  lastSeq: number,
  requestId: string,
  controller: AbortController,
) {
  const row = deps.db.sqlite
    .prepare(
      `SELECT s.last_status,c.daemon_endpoint FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.id=?`,
    )
    .get(sessionId) as { last_status: string; daemon_endpoint: string | null } | undefined
  if (!row) {
    await send(
      ws,
      errorFrame('subscribe-response', requestId, 'SessionNotFound', 'Session not found'),
    )
    return
  }
  if (!row.daemon_endpoint) {
    await send(
      ws,
      errorFrame('subscribe-response', requestId, 'ComputerOffline', 'Computer is offline'),
    )
    return
  }
  let response: Response
  try {
    response = await fetch(
      `${row.daemon_endpoint.replace(/\/+$/, '')}/api/daemon/session/messages-stream`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'x-request-id': requestId,
        },
        body: JSON.stringify({ session_id: sessionId, after_seq: lastSeq }),
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(deps.daemonStreamTimeoutMs),
        ]),
      },
    )
  } catch (error) {
    if (controller.signal.aborted) return
    const [code, message] = daemonError(error)
    await send(ws, errorFrame('subscribe-response', requestId, code, message))
    return
  }
  if (controller.signal.aborted) return
  if (!response.ok) {
    let body: unknown
    try {
      body = await response.json()
    } catch {
      body = null
    }
    const parsed = z.object({ code: z.string(), message: z.string() }).safeParse(body)
    await send(
      ws,
      errorFrame(
        'subscribe-response',
        requestId,
        parsed.success ? parsed.data.code : 'InvalidDaemonResponse',
        parsed.success ? parsed.data.message : 'Daemon returned an invalid error',
      ),
    )
    return
  }
  if (controller.signal.aborted) return
  if (
    !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') ||
    !response.body
  ) {
    await send(
      ws,
      errorFrame(
        'subscribe-response',
        requestId,
        'InvalidDaemonResponse',
        'Daemon returned an invalid SSE response',
      ),
    )
    return
  }
  const status =
    (
      {
        preparing: 'preparing',
        idle: 'idle',
        turn_running: 'turn-running',
        ended: 'ended',
        failed: 'failed',
        not_running: 'idle',
      } as Record<string, string>
    )[row.last_status] ?? 'idle'
  await send(ws, { type: 'subscribe-response', requestId, ok: true, result: { status } })
  const parser = new SseParser(),
    reader = response.body.getReader()
  let last = lastSeq
  try {
    while (true) {
      const { done, value } = await reader.read()
      const blocks = parser.push(value ?? new Uint8Array(), done)
      for (const block of blocks) {
        const parsed = parseBlock(block)
        const id = Number(parsed.id)
        const event = streamEvent.parse(JSON.parse(parsed.data))
        if (
          !Number.isSafeInteger(id) ||
          id !== event.seq ||
          event.sessionId !== sessionId ||
          event.seq <= last
        )
          throw new Error('InvalidSseSequence')
        await send(ws, { type: 'session-event', event })
        last = event.seq
      }
      if (done) break
    }
  } finally {
    reader.releaseLock()
  }
}
export function attachStreamWebSocket(server: Server, deps: ServerDependencies) {
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname
    if (path !== '/api/ws/stream') {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  })
  wss.on('connection', (ws: WebSocket, _req: IncomingMessage) => {
    const subscriptions = new Map<string, Subscription>(),
      tasks = new Map<string, TaskSubscription>()
    const cancelGlobal = deps.globalEvents.subscribe((event) => {
      void send(ws, { type: 'global-event', event }).catch(() => ws.terminate())
    })
    ws.on('message', (raw) => {
      let value: unknown
      try {
        value = JSON.parse(raw.toString())
      } catch {
        return
      }
      const parsed = inbound.safeParse(value)
      if (!parsed.success) return
      const msg = parsed.data
      if (msg.type === 'ping') {
        void send(ws, { type: 'pong' })
        return
      }
      if (msg.type === 'unsubscribe') {
        const old = subscriptions.get(msg.sessionId)
        old?.controller.abort()
        subscriptions.delete(msg.sessionId)
        void old?.done.finally(() =>
          send(ws, { type: 'unsubscribe-response', requestId: msg.requestId, ok: true }),
        )
        if (!old)
          void send(ws, { type: 'unsubscribe-response', requestId: msg.requestId, ok: true })
        return
      }
      if (msg.type === 'subscribe') {
        const previous = subscriptions.get(msg.sessionId)
        previous?.controller.abort()
        const controller = new AbortController()
        const start = async () => {
          await previous?.done.catch(() => {})
          await openRelay(ws, deps, msg.sessionId, msg.lastSeq, msg.requestId, controller)
        }
        const done = start()
          .catch(() => {})
          .finally(() => {
            if (subscriptions.get(msg.sessionId)?.controller === controller)
              subscriptions.delete(msg.sessionId)
          })
        subscriptions.set(msg.sessionId, { controller, done })
        return
      }
      if (msg.type === 'unsubscribe-task') {
        tasks.get(msg.taskId)?.cancel()
        tasks.delete(msg.taskId)
        void send(ws, { type: 'unsubscribe-task-response', requestId: msg.requestId, ok: true })
        return
      }
      const task = deps.db.sqlite.prepare('SELECT * FROM tasks WHERE id=?').get(msg.taskId) as
        | Record<string, unknown>
        | undefined
      if (!task) {
        void send(
          ws,
          errorFrame('subscribe-task-response', msg.requestId, 'TaskNotFound', 'Task not found'),
        )
        return
      }
      const old = tasks.get(msg.taskId)
      old?.cancel()
      const generation = {}
      const buffered: Record<string, unknown>[] = []
      let replaying = true
      const cancel = deps.taskEvents.subscribe(msg.taskId, (event) => {
        if (replaying) buffered.push(event)
        else
          void send(ws, { type: 'task-event', event: wireTaskEvent(event) }).catch(() =>
            ws.terminate(),
          )
      })
      tasks.set(msg.taskId, { cancel, generation })
      const rows = deps.db.sqlite
        .prepare('SELECT * FROM task_events WHERE task_id=? AND id>? ORDER BY id')
        .all(msg.taskId, msg.lastEventId) as Record<string, unknown>[]
      const first =
        (
          deps.db.sqlite
            .prepare('SELECT MIN(id) AS id FROM task_events WHERE task_id=?')
            .get(msg.taskId) as { id: number | null }
        ).id ?? 0
      void (async () => {
        await send(ws, {
          type: 'subscribe-task-response',
          requestId: msg.requestId,
          ok: true,
          result: { firstAvailableEventId: first },
        })
        if (tasks.get(msg.taskId)?.generation !== generation) return
        const ids = new Set(rows.map((x) => Number(x.id)))
        for (const row of rows) await send(ws, { type: 'task-event', event: wireTaskEvent(row) })
        for (const row of buffered)
          if (!ids.has(Number(row.id)))
            await send(ws, { type: 'task-event', event: wireTaskEvent(row) })
        replaying = false
      })().catch(() => ws.terminate())
    })
    ws.on('close', () => {
      cancelGlobal()
      for (const x of subscriptions.values()) x.controller.abort()
      for (const x of tasks.values()) x.cancel()
      subscriptions.clear()
      tasks.clear()
    })
  })
  return {
    close: async () => {
      for (const ws of wss.clients) ws.terminate()
      await new Promise<void>((r) => wss.close(() => r()))
    },
  }
}
