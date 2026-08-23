import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { WebSocketServer } from 'ws'
import { AcceptanceProductClient } from '../../src/acceptance-product-client.js'

let server: Server
let sockets: WebSocketServer
let baseUrl: string
const requests: Array<{ path: string; body: unknown; sessionContext: string | null }> = []
const upgrades: string[] = []

beforeEach(async () => {
  requests.length = 0
  upgrades.length = 0
  server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      requests.push({
        path: request.url ?? '',
        body: null,
        sessionContext: request.headers['x-beecodeai-session-context'] ?? null,
      })
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('workfile-proof')
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push({
      path: request.url ?? '',
      body,
      sessionContext: request.headers['x-beecodeai-session-context'] ?? null,
    })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ accepted: true }))
  })
  sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    upgrades.push(request.url ?? '')
    sockets.handleUpgrade(request, socket, head, (ws) => sockets.emit('connection', ws, request))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  for (const socket of sockets.clients) socket.terminate()
  await new Promise<void>((resolve) => sockets.close(() => resolve()))
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

it('drives comment, interrupt and close through the public HTTP API', async () => {
  const client = new AcceptanceProductClient()
  client.bindBaseUrl(baseUrl)
  await client.comment(11, 'hello')
  await client.interrupt(22)
  await client.close(22)
  await client.taskEvents(11, 7)
  await client.sessionStatus(22)
  expect(await client.readWorkfile('mention://workfile/3/9.txt')).toBe('workfile-proof')
  expect(requests).toEqual([
    {
      path: '/api/comment/create',
      body: { taskId: 11, content: 'hello' },
      sessionContext: null,
    },
    { path: '/api/session/interrupt', body: { sessionId: 22 }, sessionContext: null },
    { path: '/api/session/close', body: { sessionId: 22 }, sessionContext: null },
    {
      path: '/api/task/getEvents',
      body: { taskId: 11, afterEventId: 7 },
      sessionContext: null,
    },
    { path: '/api/session/status', body: { sessionId: 22 }, sessionContext: null },
    { path: '/api/workfile/3/9.txt', body: null, sessionContext: null },
  ])
})

it('subscribes through the public WebSocket and preserves canonical event payloads', async () => {
  const received: unknown[] = []
  const wire: unknown[] = []
  sockets.once('connection', (socket) => {
    socket.on('message', (data) => {
      const request = JSON.parse(data.toString())
      wire.push(request)
      if (request.type === 'subscribe') {
        socket.send(
          JSON.stringify({
            type: 'subscribe-response',
            requestId: request.requestId,
            ok: true,
            result: { status: 'idle' },
          }),
        )
        socket.send(
          JSON.stringify({
            type: 'session-event',
            event: { sessionId: 22, seq: 8, type: 'turn-ended', data: { outcome: 'completed' } },
          }),
        )
      } else if (request.type === 'unsubscribe') {
        socket.send(
          JSON.stringify({
            type: 'unsubscribe-response',
            requestId: request.requestId,
            ok: true,
          }),
        )
      }
    })
  })

  const client = new AcceptanceProductClient()
  client.bindBaseUrl(baseUrl)
  const subscription = await client.subscribeSession({
    sessionId: 22,
    lastSeq: 7,
    onEvent: (event) => received.push(event),
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  await subscription.close()

  expect(wire).toEqual([
    expect.objectContaining({ type: 'subscribe', sessionId: 22, lastSeq: 7 }),
    expect.objectContaining({ type: 'unsubscribe', sessionId: 22 }),
  ])
  expect(upgrades).toEqual(['/api/ws/stream'])
  expect(received).toEqual([
    { sessionId: 22, seq: 8, type: 'turn-ended', data: { outcome: 'completed' } },
  ])
})

it('rejects a pre-aborted subscription without opening a WebSocket', async () => {
  const controller = new AbortController()
  controller.abort()
  const client = new AcceptanceProductClient()
  client.bindBaseUrl(baseUrl)

  await expect(
    client.subscribeSession({
      sessionId: 22,
      lastSeq: 7,
      onEvent: () => undefined,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(upgrades).toEqual([])
})

it('fails closed before binding and never changes to a different listener', async () => {
  const client = new AcceptanceProductClient()

  await expect(client.comment(11, 'unbound')).rejects.toThrow('AcceptanceProductClientNotBound')
  client.bindBaseUrl(baseUrl)
  expect(() => client.bindBaseUrl('http://127.0.0.1:1')).toThrow(
    'AcceptanceProductClientAlreadyBound',
  )
  await client.comment(11, 'bound')
  expect(requests.at(-1)).toMatchObject({
    path: '/api/comment/create',
    body: { taskId: 11, content: 'bound' },
  })
})
