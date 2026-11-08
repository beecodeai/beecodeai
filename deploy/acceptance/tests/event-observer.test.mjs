import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test, { afterEach } from 'node:test'
import { WebSocketServer } from 'ws'
import { EventObserver } from '../verifier/event-observer.mjs'

const servers = []
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  )
})

async function fixture(handler) {
  const server = createServer()
  let protocols
  const sockets = new WebSocketServer({
    server,
    handleProtocols(offered) {
      protocols = [...offered]
      return protocols[0]
    },
  })
  sockets.on('connection', (socket) => socket.on('message', (raw) => handler(socket, JSON.parse(raw))))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(sockets, server)
  return { serverUrl: `http://127.0.0.1:${server.address().port}`, protocols: () => protocols }
}

test('subscribes from explicit task and session cursors and waits for matching events', async () => {
  const received = []
  const fixtureState = await fixture((socket, frame) => {
    received.push(frame)
    if (frame.type === 'subscribe-task') {
      socket.send(JSON.stringify({ type: 'subscribe-task-response', requestId: frame.requestId, ok: true }))
      socket.send(JSON.stringify({ type: 'task-event', event: { id: 8, type: 'comment' } }))
    } else if (frame.type === 'subscribe') {
      socket.send(JSON.stringify({ type: 'subscribe-response', requestId: frame.requestId, ok: true }))
      socket.send(
        JSON.stringify({ type: 'session-event', event: { sessionId: 4, seq: 12, type: 'TurnEnded' } }),
      )
    }
  })
  const observer = new EventObserver({ serverUrl: fixtureState.serverUrl, token: 'session-token' })
  await observer.connect()
  await observer.subscribeTask(3, 7)
  await observer.subscribeSession(4, 11)

  assert.deepEqual(await observer.waitFor((frame) => frame.type === 'task-event'), {
    type: 'task-event',
    event: { id: 8, type: 'comment' },
  })
  assert.deepEqual(await observer.waitFor((frame) => frame.type === 'session-event'), {
    type: 'session-event',
    event: { sessionId: 4, seq: 12, type: 'TurnEnded' },
  })
  assert.deepEqual(
    received.map(({ type, taskId, sessionId, lastEventId, lastSeq }) => ({
      type,
      taskId,
      sessionId,
      lastEventId,
      lastSeq,
    })),
    [
      { type: 'subscribe-task', taskId: 3, sessionId: undefined, lastEventId: 7, lastSeq: undefined },
      { type: 'subscribe', taskId: undefined, sessionId: 4, lastEventId: undefined, lastSeq: 11 },
    ],
  )
  assert.deepEqual(fixtureState.protocols(), [
    'beecodeai.session',
    'beecodeai.token.session-token',
  ])
  observer.close()
})

test('times out when no matching product fact arrives', async () => {
  const { serverUrl } = await fixture(() => {
    // Intentionally publish no matching event.
  })
  const observer = new EventObserver({ serverUrl, token: 'session-token' })
  await observer.connect()
  try {
    await assert.rejects(
      observer.waitFor(() => false, { timeoutMs: 5, label: 'resumed turn' }),
      /resumed turn deadline exceeded/,
    )
  } finally {
    observer.close()
  }
})

test('rejects pending fact waits when Server sends malformed JSON', async () => {
  const { serverUrl } = await fixture((socket) => socket.send('{invalid'))
  const observer = new EventObserver({ serverUrl, token: 'session-token' })
  await observer.connect()
  // 截止时间只兜「一直挂起」：畸形负载是本地回环往返，压在 10ms 上会在宿主繁忙时
  // 抢在 socket 错误之前超时，断言拿到的就不是 malformed JSON。
  const waiting = observer.waitFor(() => false, { timeoutMs: 5_000 })
  observer.socket.send(JSON.stringify({ type: 'trigger' }))
  const error = await waiting.catch((caught) => caught)
  observer.close()
  assert.match(error.message, /malformed JSON/)
})
