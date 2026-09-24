import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { and, asc, eq, gt, min } from 'drizzle-orm'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import { IdSchema } from './business-shared.js'
import { sessions, taskEvents, tasks as taskTable } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { type HumanFileSigner, humanFileSigner } from './human-file-access.js'
import { projectHumanEvents } from './human-projection.js'
import { repoReadActorForHuman, sessionTaskTarget, visibleRepoIds } from './repo-visibility.js'
import { taskEventRow } from './task-events.js'
import { logRelayError, openRelay, RelayTransportError } from './ws-relay.js'
import { attachUpgradeDispatcher, type UpgradeHandler } from './ws-upgrade.js'

const inbound = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('subscribe'),
      requestId: z.string().min(1),
      sessionId: IdSchema,
      lastSeq: z.number().int().safe().min(0).default(0),
    })
    .strict(),
  z
    .object({
      type: z.literal('unsubscribe'),
      requestId: z.string().min(1),
      sessionId: IdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal('subscribe-task'),
      requestId: z.string().min(1),
      taskId: z.number().int().positive(),
      lastEventId: z.number().int().safe().min(0).default(0),
    })
    .strict(),
  z
    .object({
      type: z.literal('unsubscribe-task'),
      requestId: z.string().min(1),
      taskId: z.number().int().positive(),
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
function waitForRelayRetry(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, delayMs)
    signal.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
}
class SendLane {
  private tail = Promise.resolve()
  constructor(
    private readonly ws: WebSocket,
    private readonly sender: (ws: WebSocket, value: unknown) => Promise<void> = send,
  ) {}
  private run(job: () => Promise<void>) {
    const next = this.tail.then(job)
    this.tail = next.catch(() => {})
    return next
  }
  send(value: unknown) {
    return this.run(() => this.sender(this.ws, value))
  }
  sendComputed(compute: () => Promise<unknown>) {
    return this.run(async () => this.sender(this.ws, await compute()))
  }
}
const wireTaskEvent = taskEventRow
const SESSION_PROTOCOL = 'beecodeai.session'

export interface StreamUpgradeOptions {
  send?: (ws: WebSocket, value: unknown) => Promise<void>
  projectEvents?: typeof projectHumanEvents
}

export interface StreamUpgradeHandler {
  handleUpgrade: UpgradeHandler
  revocationBarrierSize: () => number
  close: () => Promise<void>
}

export function createStreamUpgradeHandler(
  deps: ServerDependencies,
  options: StreamUpgradeOptions = {},
): StreamUpgradeHandler {
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: (protocols) => (protocols.has(SESSION_PROTOCOL) ? SESSION_PROTOCOL : false),
  })
  const connections = new WeakMap<
    WebSocket,
    {
      principal: Awaited<ReturnType<typeof deps.humanAuth.authenticateHumanToken>>
      signer: HumanFileSigner
    }
  >()
  let revocationGeneration = 0
  let nextPendingUpgradeId = 0
  const revocations: Array<{ generation: number; authSessionIds: Set<number> }> = []
  const pendingUpgrades = new Map<
    number,
    { startGeneration: number; authSessionId?: number; revoked: boolean }
  >()
  const pruneRevocations = () => {
    if (pendingUpgrades.size === 0) {
      revocations.length = 0
      return
    }
    const oldest = Math.min(...[...pendingUpgrades.values()].map((value) => value.startGeneration))
    while (revocations[0] && revocations[0].generation <= oldest) revocations.shift()
  }
  const unsubscribeRevocations = deps.humanSessionRevocations.subscribe((authSessionIds) => {
    if (authSessionIds.length === 0) return
    const revoked = new Set(authSessionIds)
    revocationGeneration += 1
    revocations.push({ generation: revocationGeneration, authSessionIds: revoked })
    for (const pending of pendingUpgrades.values())
      if (pending.authSessionId !== undefined && revoked.has(pending.authSessionId))
        pending.revoked = true
    for (const ws of wss.clients) {
      const connection = connections.get(ws)
      if (connection && revoked.has(connection.principal.authSessionId))
        ws.close(4001, 'Human session revoked')
    }
    pruneRevocations()
  })
  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
    const tokenProtocols = protocols.filter((value) => value.startsWith('beecodeai.token.'))
    if (
      protocols.length !== 2 ||
      new Set(protocols).size !== 2 ||
      !protocols.includes(SESSION_PROTOCOL) ||
      tokenProtocols.length !== 1
    ) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const rawToken = tokenProtocols[0]?.slice('beecodeai.token.'.length) ?? ''
    const pendingUpgradeId = ++nextPendingUpgradeId
    const pending: { startGeneration: number; authSessionId?: number; revoked: boolean } = {
      startGeneration: revocationGeneration,
      revoked: false,
    }
    pendingUpgrades.set(pendingUpgradeId, pending)
    const finishPendingUpgrade = () => {
      pendingUpgrades.delete(pendingUpgradeId)
      pruneRevocations()
    }
    void deps.humanAuth
      .authenticateHumanToken(rawToken)
      .then((principal) => {
        pending.authSessionId = principal.authSessionId
        pending.revoked ||= revocations.some(
          (event) =>
            event.generation > pending.startGeneration &&
            event.authSessionIds.has(principal.authSessionId),
        )
        if (socket.destroyed || pending.revoked) {
          finishPendingUpgrade()
          socket.destroy()
          return
        }
        const signer = humanFileSigner(principal, rawToken)
        wss.handleUpgrade(req, socket, head, (ws) => {
          connections.set(ws, { principal, signer })
          if (pending.revoked) {
            finishPendingUpgrade()
            ws.terminate()
            return
          }
          finishPendingUpgrade()
          wss.emit('connection', ws, req)
        })
      })
      .catch(() => {
        finishPendingUpgrade()
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
      })
  }
  wss.on('connection', (ws: WebSocket, _req: IncomingMessage) => {
    const subscriptions = new Map<number, Subscription>(),
      tasks = new Map<number, TaskSubscription>(),
      lane = new SendLane(ws, options.send),
      connection = connections.get(ws)
    if (!connection) {
      ws.terminate()
      return
    }
    const { signer } = connection
    const projectionActor = repoReadActorForHuman(
      connection.principal.userId,
      connection.principal.isSuperAdmin,
    )
    const projectEvents = options.projectEvents ?? projectHumanEvents
    const cancelGlobal = deps.globalEvents.subscribe((event) => {
      void lane.send({ type: 'global-event', event }).catch(() => ws.terminate())
    })
    ws.on('message', (raw) => {
      void (async () => {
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
          const target = await sessionTaskTarget(deps.db.orm, msg.sessionId)
          if (target && !(await visibleRepoIds(deps.db.orm, projectionActor)).has(target.repoId)) {
            void lane.send(
              errorFrame(
                'subscribe-response',
                msg.requestId,
                'PermissionDenied',
                'You do not have permission to view this session',
              ),
            )
            return
          }
          const previous = subscriptions.get(msg.sessionId)
          previous?.controller.abort()
          const controller = new AbortController()
          const start = async () => {
            await previous?.done.catch(() => {})
            let lastSeq = msg.lastSeq
            let announce = true
            let retry = 0
            while (!controller.signal.aborted) {
              try {
                const outcome = await openRelay(
                  deps,
                  msg.sessionId,
                  lastSeq,
                  msg.requestId,
                  controller,
                  (value) => lane.send(value),
                  announce,
                )
                if (!outcome.subscribed || outcome.terminal) return
                lastSeq = outcome.lastSeq
                announce = false
                retry = 0
              } catch (error) {
                if (!(error instanceof RelayTransportError)) throw error
                lastSeq = error.lastSeq
                announce = false
                retry += 1
              }
              await waitForRelayRetry(
                controller.signal,
                Math.min(100 * 2 ** Math.max(retry - 1, 0), 1_000),
              )
            }
          }
          const done = start()
            .catch(async (error) => {
              if (!controller.signal.aborted) {
                const [row] = await deps.db.orm
                  .select({ computerId: sessions.computerId })
                  .from(sessions)
                  .where(eq(sessions.id, msg.sessionId))
                if (row)
                  logRelayError({
                    requestId: msg.requestId,
                    sessionId: msg.sessionId,
                    computerId: row.computerId,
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
        const [task] = await deps.db.orm
          .select({ id: taskTable.id, repoId: taskTable.repoId })
          .from(taskTable)
          .where(eq(taskTable.id, msg.taskId))
        if (!task) {
          void lane.send(
            errorFrame('subscribe-task-response', msg.requestId, 'TaskNotFound', 'Task not found'),
          )
          return
        }
        if (!(await visibleRepoIds(deps.db.orm, projectionActor)).has(Number(task.repoId))) {
          void lane.send(
            errorFrame(
              'subscribe-task-response',
              msg.requestId,
              'PermissionDenied',
              'You do not have permission to view this task',
            ),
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
          else {
            void lane
              .sendComputed(async () => {
                const [projected] = await projectEvents(
                  deps,
                  signer,
                  [wireTaskEvent(event)],
                  projectionActor,
                )
                return { type: 'task-event', event: projected }
              })
              .catch(() => ws.terminate())
          }
        })
        tasks.set(msg.taskId, { cancel, generation })
        const rows = await deps.db.orm
          .select()
          .from(taskEvents)
          .where(and(eq(taskEvents.taskId, msg.taskId), gt(taskEvents.id, msg.lastEventId)))
          .orderBy(asc(taskEvents.id))
        const [minimum] = await deps.db.orm
          .select({ id: min(taskEvents.id) })
          .from(taskEvents)
          .where(eq(taskEvents.taskId, msg.taskId))
        const first = minimum?.id ?? 0
        void (async () => {
          await lane.send({
            type: 'subscribe-task-response',
            requestId: msg.requestId,
            ok: true,
            result: { firstAvailableEventId: first },
          })
          if (tasks.get(msg.taskId)?.generation !== generation) return
          const ids = new Set(rows.map((x) => Number(x.id)))
          const projectedRows = await projectEvents(
            deps,
            signer,
            rows.map(wireTaskEvent),
            projectionActor,
          )
          for (const event of projectedRows)
            await lane.send({
              type: 'task-event',
              event,
            })
          while (true) {
            const pending = buffered.splice(0).filter((row) => !ids.has(Number(row.id)))
            if (pending.length === 0) {
              replaying = false
              break
            }
            for (const row of pending) ids.add(Number(row.id))
            const projected = await projectEvents(
              deps,
              signer,
              pending.map(wireTaskEvent),
              projectionActor,
            )
            for (const event of projected)
              await lane.send({
                type: 'task-event',
                event,
              })
          }
        })().catch(() => ws.terminate())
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
  const revocationBarrierSize = () => pendingUpgrades.size + revocations.length
  const close = async () => {
    unsubscribeRevocations()
    pendingUpgrades.clear()
    revocations.length = 0
    for (const ws of wss.clients) ws.terminate()
    await new Promise<void>((r) => wss.close(() => r()))
  }
  return { handleUpgrade, revocationBarrierSize, close }
}

export function attachStreamWebSocket(
  server: Server,
  deps: ServerDependencies,
  options: StreamUpgradeOptions = {},
): StreamUpgradeHandler {
  const handler = createStreamUpgradeHandler(deps, options)
  attachUpgradeDispatcher(server, { '/api/ws/stream': handler.handleUpgrade })
  return handler
}
