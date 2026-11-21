import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { attachStreamWebSocket } from '../../src/ws-stream.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let db: ServerDatabase
let target: OpenTestDatabase
let deps: ServerDependencies
let server: Server
let base: string
let closeRelay: () => Promise<void>
let sendHook: ((ws: WebSocket, value: unknown) => Promise<void>) | undefined
let humanToken: string
const peers: Server[] = [],
  sockets: WebSocket[] = []
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'relay-'))
  target = await openTestDatabase('message_relay')
  db = target.database
  humanToken = await seedHumanSession(db, 'message-relay')
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'http://center.test',
    attachmentDir: join(root, 'attachments'),
    daemonTimeoutMs: 100,
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  const relay = attachStreamWebSocket(server, deps, {
    send: (ws, value) =>
      sendHook
        ? sendHook(ws, value)
        : new Promise<void>((resolve, reject) =>
            ws.send(JSON.stringify(value), (error) => (error ? reject(error) : resolve())),
          ),
  })
  closeRelay = relay.close
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const a = server.address()
  if (!a || typeof a === 'string') throw 0
  base = `http://127.0.0.1:${a.port}`
})
afterEach(async () => {
  sendHook = undefined
  await closeRelay()
  for (const socket of sockets) socket.terminate()
  sockets.length = 0
  await new Promise<void>((r) => server.close(() => r()))
  await Promise.all(peers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, body: unknown) {
  return (
    await fetch(`${base}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
      body: JSON.stringify(body),
    })
  ).json() as Promise<Record<string, unknown>>
}
async function connect() {
  const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/ws/stream`, [
    'beecodeai.session',
    `beecodeai.token.${humanToken}`,
  ])
  sockets.push(ws)
  await new Promise<void>((r, j) => {
    ws.once('open', r)
    ws.once('error', j)
  })
  return ws
}
function frames(ws: WebSocket) {
  const out: Record<string, unknown>[] = []
  ws.on('message', (x) => out.push(JSON.parse(x.toString())))
  return out
}
async function waitFor(f: () => boolean) {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 5))
  expect(f()).toBe(true)
}
async function fixture(endpoint: string) {
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,'C',decode('${computerTokenHash('1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA').toString('hex')}','hex'),1,1)`,
  )
  setTestDaemonEndpoint(1, endpoint)
  await target.client.query(`
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (2,'Agent 2',1,'claude',1,1);
    INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','x',1,1);
    INSERT INTO "tasks" ("id","repoId","title","description","status","createdAt","updatedAt") VALUES (1,1,'T','','open',1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES (1,1,2,1,'active','idle',1,1,1);
  `)
  await target.syncIdentities()
  // fixture 直插明文 computerToken；转密文，否则 relay 读 token 会 SecretDecryptFailed。
  await encryptSeededSecrets(db.orm)
}
async function fake(h: Parameters<typeof createServer>[0]) {
  const s = createServer(h)
  peers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const a = s.address()
  if (!a || typeof a === 'string') throw 0
  return `http://127.0.0.1:${a.port}`
}
const event = (seq: number, text: string) => ({
  sessionId: 1,
  seq,
  type: 'UserPrompt',
  data: { text },
})
const sse = (seq: number, text: string) =>
  `id: ${seq}\nevent: session-message\ndata: ${JSON.stringify(event(seq, text))}\n\n`
const terminalSse = (seq: number) => {
  const terminal = {
    sessionId: 1,
    seq,
    type: 'SessionTerminated',
    data: { type: 'SessionTerminated', reason: 'closed' },
  }
  return `id: ${seq}\nevent: session-message\ndata: ${JSON.stringify(terminal)}\n\n`
}
const deadTerminalSse = (seq: number) => {
  const terminal = {
    sessionId: 1,
    seq,
    type: 'SessionTerminated',
    data: { type: 'SessionTerminated', reason: 'dead', code: 'RUNTIME_WORKER_EXITED' },
  }
  return `id: ${seq}\nevent: session-message\ndata: ${JSON.stringify(terminal)}\n\n`
}
describe('message relay', () => {
  it('upgrades, pongs, and maps missing Session', async () => {
    await fixture('http://127.0.0.1:1')
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'ping' }))
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'x', sessionId: 999, lastSeq: 0 }))
    await waitFor(() => got.length === 2)
    expect(got).toContainEqual({ type: 'pong' })
    expect(got).toContainEqual({
      type: 'subscribe-response',
      requestId: 'x',
      ok: false,
      error: { code: 'SessionNotFound', message: '对话不存在' },
    })
  })
  it('announces turn-error without downgrading it to idle', async () => {
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(terminalSse(1))
    })
    await fixture(endpoint)
    await target.client.query(`UPDATE "sessions" SET "lastStatus" = 'turn_error' WHERE "id" = 1`)
    const ws = await connect(),
      got = frames(ws)

    ws.send(
      JSON.stringify({ type: 'subscribe', requestId: 'turn-error', sessionId: 1, lastSeq: 0 }),
    )

    await waitFor(() => got.some((frame) => frame.type === 'subscribe-response'))
    expect(got).toContainEqual({
      type: 'subscribe-response',
      requestId: 'turn-error',
      ok: true,
      result: { status: 'turn_error' },
    })
  })
  it('relays a SessionTerminated notice through the passthrough schema', async () => {
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      const terminal = {
        sessionId: 1,
        seq: 1,
        type: 'SessionTerminated',
        data: {
          type: 'SessionTerminated',
          reason: 'dead',
          code: 'RUNTIME_WORKER_CLOSE_FAILED',
          notice: '⚠️ 资源熔断：进程数接近上限',
        },
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`id: 1\nevent: session-message\ndata: ${JSON.stringify(terminal)}\n\n`)
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'notice', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => got.some((frame) => (frame.event as { seq?: number })?.seq === 1))
    const relayed = got.find((frame) => (frame.event as { seq?: number })?.seq === 1) as
      | { event: { data: { notice?: string } } }
      | undefined
    expect(relayed?.event.data.notice).toBe('⚠️ 资源熔断：进程数接近上限')
  })
  it('relays byte-split UTF-8 and preserves gappy seq', async () => {
    const requests: unknown[] = []
    const endpoint = await fake(async (req, res) => {
      const chunks = []
      for await (const c of req) chunks.push(c)
      requests.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const first = JSON.stringify(event(2, '中🙂'))
      const split = first.indexOf(',') + 1
      const payload = `: heartbeat\r\nid: 2\r\nevent: session-message\r\ndata: ${first.slice(0, split)}\r\ndata: ${first.slice(split)}\r\n\r\n${sse(5, '后')}`
      for (const b of Buffer.from(payload)) res.write(Buffer.from([b]))
      res.end()
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'one', sessionId: 1, lastSeq: 1 }))
    await waitFor(() => got.filter((x) => x.type === 'session-event').length === 2)
    expect(requests).toEqual([{ sessionId: 1, afterSeq: 1 }])
    expect(
      got.filter((x) => x.type === 'session-event').map((x) => (x.event as { seq: number }).seq),
    ).toEqual([2, 5])
    expect(JSON.stringify(got)).toContain('中🙂')
  })
  it('resumes a non-terminal Daemon stream from the last relayed sequence', async () => {
    const requests: unknown[] = []
    const endpoint = await fake(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      requests.push(JSON.parse(Buffer.concat(chunks).toString()))
      if (requests.length === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(sse(2, 'before restart'), () => setTimeout(() => res.destroy(), 25))
      } else if (requests.length === 2) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ code: 'ComputerOffline', message: 'Daemon is restarting' }))
      } else {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(terminalSse(3))
      }
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'resume', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => got.some((frame) => (frame.event as { seq?: number })?.seq === 3))
    expect(requests).toEqual([
      { sessionId: 1, afterSeq: 0 },
      { sessionId: 1, afterSeq: 2 },
      { sessionId: 1, afterSeq: 2 },
    ])
    expect(got.filter((frame) => frame.type === 'subscribe-response')).toHaveLength(1)
  })
  it('resumes after a recoverable dead terminal until the Session is closed', async () => {
    const requests: unknown[] = []
    const endpoint = await fake(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      requests.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(requests.length === 1 ? deadTerminalSse(2) : terminalSse(3))
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(
      JSON.stringify({ type: 'subscribe', requestId: 'resume-dead', sessionId: 1, lastSeq: 0 }),
    )
    await waitFor(() => got.some((frame) => (frame.event as { seq?: number })?.seq === 3))
    expect(requests).toEqual([
      { sessionId: 1, afterSeq: 0 },
      { sessionId: 1, afterSeq: 2 },
    ])
    expect(got.filter((frame) => frame.type === 'subscribe-response')).toHaveLength(1)
  })
  it('reconnects after a closed Runtime while active and stops on dead when desired ended', async () => {
    const requests: unknown[] = []
    const endpoint = await fake(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      requests.push(JSON.parse(Buffer.concat(chunks).toString()))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (requests.length === 1) {
        res.end(terminalSse(2))
        return
      }
      await target.client.query(
        `UPDATE "sessions" SET "desiredState"='ended', "desiredReason"='close', "desiredEndedAt"=2 WHERE "id"=1`,
      )
      res.end(`${sse(3, 'after recovery')}${deadTerminalSse(4)}`)
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(
      JSON.stringify({
        type: 'subscribe',
        requestId: 'runtime-recovery',
        sessionId: 1,
        lastSeq: 0,
      }),
    )
    await waitFor(() => got.some((frame) => (frame.event as { seq?: number })?.seq === 4))
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(requests).toEqual([
      { sessionId: 1, afterSeq: 0 },
      { sessionId: 1, afterSeq: 2 },
    ])
    expect(got.filter((frame) => frame.type === 'subscribe-response')).toHaveLength(1)
  })
  it('preserves known and unknown event extensions while enforcing relay identity', async () => {
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const known = {
        sessionId: 1,
        seq: 2,
        type: 'UserPrompt',
        data: { text: 'go', futureData: 1 },
        futureEvent: true,
      }
      const future = {
        sessionId: 1,
        seq: 3,
        type: 'FutureEvent',
        data: { raw: 'visible' },
        futureEvent: 2,
      }
      res.end(
        `id: 2\nevent: session-message\ndata: ${JSON.stringify(known)}\n\nid: 3\nevent: session-message\ndata: ${JSON.stringify(future)}\n\n`,
      )
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'future', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => got.filter((x) => x.type === 'session-event').length === 2)
    const events = got.filter((x) => x.type === 'session-event').map((x) => x.event)
    expect(events).toEqual([
      {
        sessionId: 1,
        seq: 2,
        type: 'UserPrompt',
        data: { text: 'go', futureData: 1 },
        futureEvent: true,
      },
      { sessionId: 1, seq: 3, type: 'FutureEvent', data: { raw: 'visible' }, futureEvent: 2 },
    ])
  })
  it('uses independent streams and aborts one on unsubscribe', async () => {
    let opened = 0,
      aborted = 0
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      opened++
      res.on('close', () => aborted++)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse(opened, `v${opened}`))
    })
    await fixture(endpoint)
    const a = await connect(),
      b = await connect(),
      af = frames(a),
      bf = frames(b)
    a.send(JSON.stringify({ type: 'subscribe', requestId: 'a', sessionId: 1, lastSeq: 0 }))
    b.send(JSON.stringify({ type: 'subscribe', requestId: 'b', sessionId: 1, lastSeq: 0 }))
    await waitFor(
      () =>
        opened === 2 &&
        af.some((x) => x.type === 'session-event') &&
        bf.some((x) => x.type === 'session-event'),
    )
    a.send(JSON.stringify({ type: 'unsubscribe', requestId: 'u', sessionId: 1 }))
    await waitFor(() => aborted >= 1 && af.some((x) => x.type === 'unsubscribe-response'))
    expect(b.readyState).toBe(WebSocket.OPEN)
  })
  it('replays task events then sends live and four global types', async () => {
    await fixture('http://127.0.0.1:1')
    await rpc('comment/create', { taskId: 1, content: 'old' })
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe-task', requestId: 't1', taskId: 1, lastEventId: 0 }))
    await waitFor(() => got.some((x) => x.type === 'task-event'))
    await rpc('comment/create', { taskId: 1, content: 'live' })
    await rpc('agent/create', { name: 'Fixture agent a2', computerId: 1, runtimeType: 'claude' })
    const created = await rpc('task/create', { repoId: 1, title: 'Created over WS' })
    await rpc('comment/create', {
      taskId: created.id,
      content: '',
      agentChanges: [{ action: 'assign_agent', agentId: 2 }],
    })
    await rpc('comment/create', {
      taskId: created.id,
      content: '',
      agentChanges: [{ action: 'pause_agent', agentId: 2 }],
    })
    await waitFor(() => {
      const types = got
        .filter((x) => x.type === 'global-event')
        .map((x) => (x.event as { type: string }).type)
      return (
        got.filter((x) => x.type === 'task-event').length === 2 &&
        ['task.created', 'task.updated', 'session.created', 'session.updated'].every((x) =>
          types.includes(x),
        )
      )
    })
  })
  it('maps Daemon JSON errors before stream and drops invalid post-stream seq', async () => {
    let call = 0
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      call++
      if (call === 1) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({ code: 'MessageStoreNotFound', message: 'Message store not found' }),
        )
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse(3, 'ok') + sse(2, 'bad'))
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'e', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => got.some((x) => x.type === 'subscribe-response'))
    expect(got).toContainEqual({
      type: 'subscribe-response',
      requestId: 'e',
      ok: false,
      error: { code: 'MessageStoreNotFound', message: 'Message store not found' },
    })
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'p', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => got.some((x) => x.type === 'session-event'))
    await new Promise((r) => setTimeout(r, 20))
    expect(
      got.filter((x) => x.type === 'session-event').map((x) => (x.event as { seq: number }).seq),
    ).toEqual([3])
  })
  it('aborts the Daemon stream when the APP socket closes', async () => {
    let closed = false
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      res.on('close', () => (closed = true))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse(2, 'live'))
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'x', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => got.some((x) => x.type === 'session-event'))
    ws.close()
    await waitFor(() => closed)
  })
  it('keeps live delivery beyond the ordinary Daemon RPC timeout', async () => {
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse(2, 'early'))
      await new Promise((resolve) => setTimeout(resolve, 200))
      res.end(sse(3, 'late'))
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'long', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => got.filter((x) => x.type === 'session-event').length === 2)
    expect(
      got.filter((x) => x.type === 'session-event').map((x) => (x.event as { seq: number }).seq),
    ).toEqual([2, 3])
  })
  it('serializes the shared WS send lane and backpressures Session events', async () => {
    let release!: () => void
    const blocked = new Promise<void>((resolve) => (release = resolve))
    let sessionSends = 0
    sendHook = async (ws, value) => {
      if ((value as { type?: string }).type === 'session-event' && ++sessionSends === 1)
        await blocked
      await new Promise<void>((resolve, reject) =>
        ws.send(JSON.stringify(value), (error) => (error ? reject(error) : resolve())),
      )
    }
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse(2, 'one') + sse(3, 'two'))
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'slow', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => sessionSends === 1)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(sessionSends).toBe(1)
    release()
    await waitFor(() => got.filter((x) => x.type === 'session-event').length === 2)
  })
  it('server relay shutdown aborts and drains the Daemon stream', async () => {
    let closed = false
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      res.on('close', () => (closed = true))
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(sse(2, 'live'))
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'stop', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => got.some((x) => x.type === 'session-event'))
    await closeRelay()
    await waitFor(() => closed)
  })
  it('rejects invalid UTF-8 and logs only structured relay metadata', async () => {
    const canary = 'MUST_NOT_LOG_BODY_455'
    const logs: string[] = []
    const original = console.error
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(' '))
    try {
      const endpoint = await fake(async (req, res) => {
        for await (const _ of req) {
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(
          Buffer.from(
            `id: 2\nevent: session-message\ndata: {"sessionId":1,"seq":2,"type":"UserPrompt","data":{"text":"${canary}`,
            'utf8',
          ),
        )
        res.end(Buffer.from([0xff, 0x0a, 0x7d, 0x7d, 0x0a, 0x0a]))
      })
      await fixture(endpoint)
      const ws = await connect(),
        got = frames(ws)
      ws.send(JSON.stringify({ type: 'subscribe', requestId: 'utf8', sessionId: 1, lastSeq: 0 }))
      await waitFor(() => logs.length === 1)
      expect(got.filter((x) => x.type === 'session-event')).toEqual([])
      expect(logs[0]).toContain('InvalidUtf8')
      expect(logs[0]).toContain('requestId')
      expect(logs[0]).toContain('sessionId')
      expect(logs[0]).not.toContain(canary)
    } finally {
      console.error = original
    }
  })
  it('does not persist body canary', async () => {
    const canary = 'BODY_CANARY_455_中🙂'
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse(2, canary))
    })
    await fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'x', sessionId: 1, lastSeq: 0 }))
    await waitFor(() => got.some((x) => x.type === 'session-event'))
    for (const file of readdirSync(root, { recursive: true })
      .map(String)
      .filter((x) => !x.endsWith('-shm') && !x.endsWith('-wal') && !x.endsWith('attachments')))
      expect(readFileSync(join(root, file)).includes(Buffer.from(canary))).toBe(false)
  })
})

it('publishes scheduler-created Events and projections to already connected subscribers', async () => {
  await fixture('http://127.0.0.1:1')
  const ws = await connect(),
    got = frames(ws)
  ws.send(
    JSON.stringify({ type: 'subscribe-task', requestId: 'scheduled', taskId: 1, lastEventId: 0 }),
  )
  await waitFor(() => got.some((x) => x.type === 'subscribe-task-response'))
  const d = deps
  await target.client.query(
    `UPDATE "tasks" SET "agentIds"='[2]'::jsonb,"executorAgentId"=2,"autoFollowUpEnabled"=true,"autoFollowUpLastActivityAt"=1 WHERE "id"=1`,
  )
  await new (await import('../../src/scheduler.js')).Scheduler(d.db.orm, {
    wakeTask: () => {},
    enqueueTask: () => {},
    autoFollowUpMs: 1,
    now: () => 10,
    committedChanges: d.committedChanges,
  }).tick()
  await waitFor(
    () =>
      got.some(
        (x) => x.type === 'task-event' && (x.event as { type?: string }).type === 'auto_follow_up',
      ) &&
      got.some(
        (x) => x.type === 'global-event' && (x.event as { type?: string }).type === 'task.updated',
      ),
  )
})
