import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { and, asc, eq, gt, min } from 'drizzle-orm'
import { WebSocket, WebSocketServer } from 'ws'
import { z } from 'zod'
import { IdSchema } from './business-shared.js'
import { CLIENT_IP_HEADER, normalizeIp } from './client-ip.js'
import { sessions, taskEvents } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { GlobalEventVisibility, type WsIdentity } from './global-event-visibility.js'
import type { GlobalEvent } from './global-events.js'
import { type HumanFileSigner, humanFileSigner } from './human-file-access.js'
import { projectHumanEvents } from './human-projection.js'
import { resolveRepoReadActorForUser } from './repo-visibility.js'
import { assertSessionAccess, assertTaskAccess } from './resource-access.js'
import { RpcError } from './rpc.js'
import { taskEventRow } from './task-events.js'
import {
  logWsAuthOut,
  logWsClose,
  logWsGlobalEventSkipped,
  logWsHandshakeOut,
  logWsRpc,
  logWsUpgradeIn,
  logWsUpgradeRejected,
} from './ws-logger.js'
import { logRelayError, openRelay, RelayTransportError } from './ws-relay.js'
import { attachUpgradeDispatcher, type UpgradeHandler } from './ws-upgrade.js'

const inbound = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    requestId: z.string().min(1),
    sessionId: IdSchema,
    lastSeq: z.number().int().safe().min(0).default(0),
  }),
  z.object({
    type: z.literal('unsubscribe'),
    requestId: z.string().min(1),
    sessionId: IdSchema,
  }),
  z.object({
    type: z.literal('subscribe-task'),
    requestId: z.string().min(1),
    taskId: z.number().int().positive(),
    lastEventId: z.number().int().safe().min(0).default(0),
  }),
  z.object({
    type: z.literal('unsubscribe-task'),
    requestId: z.string().min(1),
    taskId: z.number().int().positive(),
  }),
  z.object({ type: z.literal('ping') }),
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
    // tail 只负责串行：失败由 run 返回给调用方，这里只需要链条不断。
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
  /** 测试专用：鉴权通过、注册订阅之前的挂起点，用于确定性复现并发撤权窗口。 */
  afterAuthorize?: (kind: 'session' | 'task', id: number) => Promise<void>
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
      requestId: string | null
      clientIp: string | null
      connectedAt: number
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
      if (
        connection?.principal.authSessionId !== undefined &&
        revoked.has(connection.principal.authSessionId)
      )
        ws.close(4001, 'Human session revoked')
    }
    pruneRevocations()
  })
  const unsubscribeAccessChanges = deps.accessChanges.subscribe((userIds) => {
    if (userIds.length === 0) return
    const affected = new Set(userIds)
    for (const ws of wss.clients) {
      const connection = connections.get(ws)
      if (connection && affected.has(connection.principal.userId)) ws.close(4003, 'Access revoked')
    }
  })
  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const startedAt = Date.now()
    let path = '/api/ws/stream'
    let requestId: string | null = null
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
      path = url.pathname
      requestId = url.searchParams.get('requestId')
    } catch {
      // 保持默认值，日志不因 URL 解析失败而中断
    }
    const rawClientIpHeader = req.headers[CLIENT_IP_HEADER]
    const clientIp =
      normalizeIp(Array.isArray(rawClientIpHeader) ? rawClientIpHeader[0] : rawClientIpHeader) ??
      normalizeIp(req.socket.remoteAddress) ??
      null
    logWsUpgradeIn(requestId, clientIp, path)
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
      logWsUpgradeRejected(requestId, clientIp, 'protocol')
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
        const authSessionId = principal.authSessionId
        if (authSessionId === undefined) {
          finishPendingUpgrade()
          socket.destroy()
          return
        }
        logWsAuthOut(requestId, 'ok', Date.now() - startedAt, {
          userId: principal.userId,
          authSessionId,
        })
        pending.authSessionId = authSessionId
        pending.revoked ||= revocations.some(
          (event) =>
            event.generation > pending.startGeneration && event.authSessionIds.has(authSessionId),
        )
        if (socket.destroyed || pending.revoked) {
          finishPendingUpgrade()
          socket.destroy()
          return
        }
        const signer = humanFileSigner(authSessionId)
        wss.handleUpgrade(req, socket, head, (ws) => {
          connections.set(ws, { principal, signer, requestId, clientIp, connectedAt: Date.now() })
          logWsHandshakeOut(requestId, 101, Date.now() - startedAt)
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
        logWsAuthOut(requestId, 'fail', Date.now() - startedAt)
        logWsHandshakeOut(requestId, 401, Date.now() - startedAt)
        finishPendingUpgrade()
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
      })
  }
  // 全局事件：处理器级一个订阅 + 连接注册表。每个事件只解析一次作用域（电脑状态、团队存活），
  // 再扇出到所有连接做身份匹配；不是每条连接各自解析。
  // 懒初始化：组装阶段不碰 deps.db（测试里有只提供部分依赖的 fake）。
  let globalVisibility: GlobalEventVisibility | undefined
  const visibility = () => (globalVisibility ??= new GlobalEventVisibility(deps.db.orm))
  const clients = new Map<WebSocket, { identity: WsIdentity; lane: SendLane }>()
  const deliverGlobalEvent = async (event: GlobalEvent) => {
    try {
      const scope = await visibility().resolveScope(event)
      if (!scope) return
      for (const [ws, client] of clients) {
        if (!(await visibility().matches(scope, client.identity))) continue
        void client.lane.send({ type: 'global-event', event }).catch(() => ws.terminate())
      }
    } catch (error) {
      // fail-closed：丢弃这一条提示，不广播、不断连。
      logWsGlobalEventSkipped(error)
    }
  }
  const cancelGlobal = deps.globalEvents.subscribe((event) => {
    void deliverGlobalEvent(event)
  })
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
    const projectEvents = options.projectEvents ?? projectHumanEvents
    const authorizeSubscription = async (
      kind: 'session' | 'task',
      id: number,
    ): Promise<{ ok: true } | { ok: false; code: string; message: string }> => {
      try {
        const actor = await resolveRepoReadActorForUser(deps.db.orm, connection.principal.userId)
        if (kind === 'session') await assertSessionAccess(deps.db.orm, actor, id, { human: true })
        else await assertTaskAccess(deps.db.orm, actor, id)
        if (options.afterAuthorize) await options.afterAuthorize(kind, id)
        return { ok: true }
      } catch (error) {
        if (!(error instanceof RpcError)) throw error
        const code =
          kind === 'task' && error.code === 'ObjectNotFound' ? 'TaskNotFound' : error.code
        return { ok: false, code, message: error.message }
      }
    }
    clients.set(ws, {
      identity: {
        userId: connection.principal.userId,
        isSuperAdmin: connection.principal.isSuperAdmin === true,
      },
      lane,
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
        const rpcStart = Date.now()
        if (msg.type === 'ping') {
          void lane.send({ type: 'pong' }).catch(() => {})
          return
        }
        if (msg.type === 'unsubscribe') {
          logWsRpc(
            msg.requestId,
            connection.requestId,
            'unsubscribe',
            msg.sessionId,
            'ok',
            Date.now() - rpcStart,
          )
          const old = subscriptions.get(msg.sessionId)
          old?.controller.abort()
          subscriptions.delete(msg.sessionId)
          void old?.done
            .finally(() =>
              lane.send({ type: 'unsubscribe-response', requestId: msg.requestId, ok: true }),
            )
            .catch(() => {})
          if (!old)
            void lane
              .send({ type: 'unsubscribe-response', requestId: msg.requestId, ok: true })
              .catch(() => {})
          return
        }
        if (msg.type === 'subscribe') {
          const decision = await authorizeSubscription('session', msg.sessionId)
          logWsRpc(
            msg.requestId,
            connection.requestId,
            'subscribe',
            msg.sessionId,
            decision.ok ? 'ok' : decision.code,
            Date.now() - rpcStart,
          )
          const previous = subscriptions.get(msg.sessionId)
          if (!decision.ok) {
            previous?.controller.abort()
            subscriptions.delete(msg.sessionId)
            await lane.send(
              errorFrame('subscribe-response', msg.requestId, decision.code, decision.message),
            )
            return
          }
          if (ws.readyState !== WebSocket.OPEN) {
            previous?.controller.abort()
            subscriptions.delete(msg.sessionId)
            return
          }
          previous?.controller.abort()
          const controller = new AbortController()
          const start = async () => {
            // 上一路中继的失败已在 done 的 catch 里用 logRelayError 记过（未中止时），这里只等它结束。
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
          logWsRpc(
            msg.requestId,
            connection.requestId,
            'unsubscribe-task',
            msg.taskId,
            'ok',
            Date.now() - rpcStart,
          )
          tasks.get(msg.taskId)?.cancel()
          tasks.delete(msg.taskId)
          void lane
            .send({ type: 'unsubscribe-task-response', requestId: msg.requestId, ok: true })
            .catch(() => {})
          return
        }
        const decision = await authorizeSubscription('task', msg.taskId)
        logWsRpc(
          msg.requestId,
          connection.requestId,
          'subscribe-task',
          msg.taskId,
          decision.ok ? 'ok' : decision.code,
          Date.now() - rpcStart,
        )
        if (!decision.ok) {
          tasks.get(msg.taskId)?.cancel()
          tasks.delete(msg.taskId)
          await lane.send(
            errorFrame('subscribe-task-response', msg.requestId, decision.code, decision.message),
          )
          return
        }
        if (ws.readyState !== WebSocket.OPEN) return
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
                const [projected] = await projectEvents(deps, signer, [wireTaskEvent(event)])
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
          const projectedRows = await projectEvents(deps, signer, rows.map(wireTaskEvent))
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
            const projected = await projectEvents(deps, signer, pending.map(wireTaskEvent))
            for (const event of projected)
              await lane.send({
                type: 'task-event',
                event,
              })
          }
        })().catch(() => ws.terminate())
      })().catch(() => ws.terminate())
    })
    ws.on('close', (code, reason) => {
      logWsClose(
        connection.requestId,
        code,
        reason.toString(),
        Date.now() - connection.connectedAt,
        connection.principal.userId,
      )
      clients.delete(ws)
      for (const x of subscriptions.values()) x.controller.abort()
      for (const x of tasks.values()) x.cancel()
      subscriptions.clear()
      tasks.clear()
    })
  })
  const revocationBarrierSize = () => pendingUpgrades.size + revocations.length
  const close = async () => {
    cancelGlobal()
    clients.clear()
    unsubscribeRevocations()
    unsubscribeAccessChanges()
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
