import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import type { ServerDependencies } from './dependencies.js'
import { logRelayError, openRelay } from './ws-relay.js'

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
class SendLane {
  private tail = Promise.resolve()
  constructor(
    private readonly ws: WebSocket,
    private readonly sender: (ws: WebSocket, value: unknown) => Promise<void> = send,
  ) {}
  send(value: unknown) {
    const next = this.tail.then(() => this.sender(this.ws, value))
    this.tail = next.catch(() => {})
    return next
  }
}
function wireTaskEvent(row: Record<string, unknown>) {
  const payload = JSON.parse(String(row.payload ?? '{}')) as object
  return { ...row, ...payload, payload: undefined }
}
export function attachStreamWebSocket(
  server: Server,
  deps: ServerDependencies,
  options: { send?: (ws: WebSocket, value: unknown) => Promise<void> } = {},
) {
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
      tasks = new Map<string, TaskSubscription>(),
      lane = new SendLane(ws, options.send)
    const cancelGlobal = deps.globalEvents.subscribe((event) => {
      void lane.send({ type: 'global-event', event }).catch(() => ws.terminate())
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
        void lane.send({ type: 'pong' })
        return
      }
      if (msg.type === 'unsubscribe') {
        const old = subscriptions.get(msg.sessionId)
        old?.controller.abort()
        subscriptions.delete(msg.sessionId)
        void old?.done.finally(() =>
          lane.send({ type: 'unsubscribe-response', requestId: msg.requestId, ok: true }),
        )
        if (!old)
          void lane.send({ type: 'unsubscribe-response', requestId: msg.requestId, ok: true })
        return
      }
      if (msg.type === 'subscribe') {
        const previous = subscriptions.get(msg.sessionId)
        previous?.controller.abort()
        const controller = new AbortController()
        const start = async () => {
          await previous?.done.catch(() => {})
          await openRelay(deps, msg.sessionId, msg.lastSeq, msg.requestId, controller, (value) =>
            lane.send(value),
          )
        }
        const done = start()
          .catch((error) => {
            if (!controller.signal.aborted) {
              const row = deps.db.sqlite
                .prepare(
                  `SELECT c.daemon_endpoint FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.id=?`,
                )
                .get(msg.sessionId) as { daemon_endpoint: string | null } | undefined
              if (row?.daemon_endpoint)
                logRelayError({
                  requestId: msg.requestId,
                  sessionId: msg.sessionId,
                  endpoint: row.daemon_endpoint,
                  phase: 'stream',
                  error,
                })
            }
          })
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
        void lane.send({ type: 'unsubscribe-task-response', requestId: msg.requestId, ok: true })
        return
      }
      const task = deps.db.sqlite.prepare('SELECT * FROM tasks WHERE id=?').get(msg.taskId) as
        | Record<string, unknown>
        | undefined
      if (!task) {
        void lane.send(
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
          void lane
            .send({ type: 'task-event', event: wireTaskEvent(event) })
            .catch(() => ws.terminate())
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
        await lane.send({
          type: 'subscribe-task-response',
          requestId: msg.requestId,
          ok: true,
          result: { firstAvailableEventId: first },
        })
        if (tasks.get(msg.taskId)?.generation !== generation) return
        const ids = new Set(rows.map((x) => Number(x.id)))
        for (const row of rows) await lane.send({ type: 'task-event', event: wireTaskEvent(row) })
        for (const row of buffered)
          if (!ids.has(Number(row.id)))
            await lane.send({ type: 'task-event', event: wireTaskEvent(row) })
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
