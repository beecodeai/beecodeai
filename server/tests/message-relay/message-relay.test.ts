import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { attachStreamWebSocket } from '../../src/ws-stream.js'

let root: string, db: ServerDatabase, deps: ServerDependencies, server: Server, base: string
let closeRelay: () => Promise<void>
let sendHook: ((ws: WebSocket, value: unknown) => Promise<void>) | undefined
const peers: Server[] = [],
  sockets: WebSocket[] = []
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'relay-'))
  db = openDatabase(join(root, 'server.db'))
  deps = createServerDependencies(db, {
    publicUrl: 'http://center.test',
    attachmentDir: join(root, 'attachments'),
    daemonTimeoutMs: 100,
  })
  server = createServer(
    toNodeHandler(buildApp({ deps, router: createRouter(), version: 'test' }), deps),
  )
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
  db.close()
  rmSync(root, { recursive: true, force: true })
})
async function rpc(method: string, body: unknown) {
  return (
    await fetch(`${base}/api/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  ).json() as Promise<Record<string, unknown>>
}
async function connect() {
  const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/ws/stream`)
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
function fixture(endpoint: string) {
  db.sqlite.exec(
    `INSERT INTO computers(id,displayName,daemonEndpoint,createdAt,updatedAt) VALUES('c','C','${endpoint}',1,1); INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES('a','c','claude',1,1); INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r','git','x',1,1); INSERT INTO tasks(id,num,repoId,title,description,status,createdAt,updatedAt) VALUES('t',1,'r','T','','open',1,1); INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,lastStatus,lastStatusAt,createdAt,updatedAt) VALUES('s','t','a','c','active','idle',1,1,1);`,
  )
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
  sessionId: 's',
  seq,
  type: 'UserPrompt',
  data: { text },
})
const sse = (seq: number, text: string) =>
  `id: ${seq}\nevent: session-message\ndata: ${JSON.stringify(event(seq, text))}\n\n`
describe('message relay', () => {
  it('upgrades, pongs, and maps missing Session', async () => {
    fixture('http://127.0.0.1:1')
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'ping' }))
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'x', sessionId: 'missing', lastSeq: 0 }))
    await waitFor(() => got.length === 2)
    expect(got).toContainEqual({ type: 'pong' })
    expect(got).toContainEqual({
      type: 'subscribe-response',
      requestId: 'x',
      ok: false,
      error: { code: 'SessionNotFound', message: 'Session not found' },
    })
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
    fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'one', sessionId: 's', lastSeq: 1 }))
    await waitFor(() => got.filter((x) => x.type === 'session-event').length === 2)
    expect(requests).toEqual([{ sessionId: 's', afterSeq: 1 }])
    expect(
      got.filter((x) => x.type === 'session-event').map((x) => (x.event as { seq: number }).seq),
    ).toEqual([2, 5])
    expect(JSON.stringify(got)).toContain('中🙂')
  })
  it('preserves known and unknown event extensions while enforcing relay identity', async () => {
    const endpoint = await fake(async (req, res) => {
      for await (const _ of req) {
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const known = {
        sessionId: 's',
        seq: 2,
        type: 'UserPrompt',
        data: { text: 'go', futureData: 1 },
        futureEvent: true,
      }
      const future = {
        sessionId: 's',
        seq: 3,
        type: 'FutureEvent',
        data: { raw: 'visible' },
        futureEvent: 2,
      }
      res.end(
        `id: 2\nevent: session-message\ndata: ${JSON.stringify(known)}\n\nid: 3\nevent: session-message\ndata: ${JSON.stringify(future)}\n\n`,
      )
    })
    fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'future', sessionId: 's', lastSeq: 0 }))
    await waitFor(() => got.filter((x) => x.type === 'session-event').length === 2)
    const events = got.filter((x) => x.type === 'session-event').map((x) => x.event)
    expect(events).toEqual([
      {
        sessionId: 's',
        seq: 2,
        type: 'UserPrompt',
        data: { text: 'go', futureData: 1 },
        futureEvent: true,
      },
      { sessionId: 's', seq: 3, type: 'FutureEvent', data: { raw: 'visible' }, futureEvent: 2 },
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
    fixture(endpoint)
    const a = await connect(),
      b = await connect(),
      af = frames(a),
      bf = frames(b)
    a.send(JSON.stringify({ type: 'subscribe', requestId: 'a', sessionId: 's', lastSeq: 0 }))
    b.send(JSON.stringify({ type: 'subscribe', requestId: 'b', sessionId: 's', lastSeq: 0 }))
    await waitFor(
      () =>
        opened === 2 &&
        af.some((x) => x.type === 'session-event') &&
        bf.some((x) => x.type === 'session-event'),
    )
    a.send(JSON.stringify({ type: 'unsubscribe', requestId: 'u', sessionId: 's' }))
    await waitFor(() => aborted >= 1 && af.some((x) => x.type === 'unsubscribe-response'))
    expect(b.readyState).toBe(WebSocket.OPEN)
  })
  it('replays task events then sends live and four global types', async () => {
    fixture('http://127.0.0.1:1')
    await rpc('comment/create', { taskId: 't', content: 'old' })
    const ws = await connect(),
      got = frames(ws)
    ws.send(
      JSON.stringify({ type: 'subscribe-task', requestId: 't1', taskId: 't', lastEventId: 0 }),
    )
    await waitFor(() => got.some((x) => x.type === 'task-event'))
    await rpc('comment/create', { taskId: 't', content: 'live' })
    await rpc('agent/create', { id: 'a2', computerId: 'c', runtimeType: 'claude' })
    const created = await rpc('task/create', { repoId: 'r', title: 'Created over WS' })
    await rpc('task/updateAgents', {
      id: created.id,
      changes: [{ action: 'assign_agent', agentId: 'a2' }],
    })
    await rpc('task/updateAgents', {
      id: created.id,
      changes: [{ action: 'pause_agent', agentId: 'a2' }],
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
    fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'e', sessionId: 's', lastSeq: 0 }))
    await waitFor(() => got.some((x) => x.type === 'subscribe-response'))
    expect(got).toContainEqual({
      type: 'subscribe-response',
      requestId: 'e',
      ok: false,
      error: { code: 'MessageStoreNotFound', message: 'Message store not found' },
    })
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'p', sessionId: 's', lastSeq: 0 }))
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
    fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'x', sessionId: 's', lastSeq: 0 }))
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
    fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'long', sessionId: 's', lastSeq: 0 }))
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
    fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'slow', sessionId: 's', lastSeq: 0 }))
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
    fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'stop', sessionId: 's', lastSeq: 0 }))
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
            `id: 2\nevent: session-message\ndata: {"sessionId":"s","seq":2,"type":"UserPrompt","data":{"text":"${canary}`,
            'utf8',
          ),
        )
        res.end(Buffer.from([0xff, 0x0a, 0x7d, 0x7d, 0x0a, 0x0a]))
      })
      fixture(endpoint)
      const ws = await connect(),
        got = frames(ws)
      ws.send(JSON.stringify({ type: 'subscribe', requestId: 'utf8', sessionId: 's', lastSeq: 0 }))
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
    fixture(endpoint)
    const ws = await connect(),
      got = frames(ws)
    ws.send(JSON.stringify({ type: 'subscribe', requestId: 'x', sessionId: 's', lastSeq: 0 }))
    await waitFor(() => got.some((x) => x.type === 'session-event'))
    for (const file of readdirSync(root, { recursive: true })
      .map(String)
      .filter((x) => !x.endsWith('-shm') && !x.endsWith('-wal') && !x.endsWith('attachments')))
      expect(readFileSync(join(root, file)).includes(Buffer.from(canary))).toBe(false)
  })
})

it('publishes scheduler-created Events and projections to already connected subscribers', async () => {
  fixture('http://127.0.0.1:1')
  const ws = await connect(),
    got = frames(ws)
  ws.send(
    JSON.stringify({ type: 'subscribe-task', requestId: 'scheduled', taskId: 't', lastEventId: 0 }),
  )
  await waitFor(() => got.some((x) => x.type === 'subscribe-task-response'))
  const d = deps
  d.db.sqlite
    .prepare(
      `UPDATE tasks SET agentIds='["a"]',executorAgentId='a',autoFollowUpEnabled=1,autoFollowUpLastActivityAt=1 WHERE id='t'`,
    )
    .run()
  await new (await import('../../src/scheduler.js')).Scheduler(d.db.sqlite, {
    wakeTask: () => {},
    autoFollowUpMs: 1,
    replyReminderMs: 60_000,
    now: () => 10,
    committedChanges: d.committedChanges,
  }).tick()
  await waitFor(
    () =>
      got.some(
        (x) => x.type === 'task-event' && (x.event as { kind?: string }).kind === 'auto_follow_up',
      ) &&
      got.some(
        (x) => x.type === 'global-event' && (x.event as { type?: string }).type === 'task.updated',
      ),
  )
})

it('deduplicates Task Event publication from overlapping committed snapshots', () => {
  fixture('http://127.0.0.1:1')
  const published: number[] = []
  deps.taskEvents.subscribe('t', (event) => published.push(event.id))
  const first = deps.committedChanges.capture()
  const second = deps.committedChanges.capture()
  deps.db.sqlite
    .prepare(
      "INSERT INTO taskEvents(taskId,type,authorType,createdAt,payload) VALUES('t','comment','system',2,'{\"content\":\"once\"}')",
    )
    .run()
  deps.committedChanges.publish(first)
  deps.committedChanges.publish(second)
  expect(published).toHaveLength(1)
})
