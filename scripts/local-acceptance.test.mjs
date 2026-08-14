import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'node:test'
import {
  assertServerHealth,
  cleanupEnvironment,
  parseArguments,
  waitForWebSocketReady,
} from './local-acceptance.mjs'

const requireFromServer = createRequire(new URL('../server/package.json', import.meta.url))
const { WebSocketServer } = requireFromServer('ws')
const servers = []
const children = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise((resolve) => server.close(() => resolve())),
    ),
  )
})

test('parseArguments accepts only the explicit data retention switch', () => {
  assert.deepEqual(parseArguments([]), { keepData: false })
  assert.deepEqual(parseArguments(['--keep-data']), { keepData: true })
  assert.throws(() => parseArguments(['--port=1234']), /Unknown argument: --port=1234/)
})

test('assertServerHealth accepts only the canonical readiness response', () => {
  assert.deepEqual(
    assertServerHealth({ service: 'beecodeai-server', version: '0.1.0', ready: true }),
    { service: 'beecodeai-server', version: '0.1.0', ready: true },
  )
  assert.throws(
    () => assertServerHealth({ service: 'beecodeai-server', version: '0.1.0', ready: true, extra: 1 }),
    /Server health response is not canonical/,
  )
})

test('waitForWebSocketReady sends the Webapp Origin and requires an application pong', async () => {
  let observedOrigin = null
  const httpServer = createServer()
  const wss = new WebSocketServer({ server: httpServer })
  servers.push(wss, httpServer)
  wss.on('connection', (socket, request) => {
    observedOrigin = request.headers.origin
    socket.on('message', (raw) => {
      if (JSON.parse(raw.toString()).type === 'ping') socket.send(JSON.stringify({ type: 'pong' }))
    })
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const address = httpServer.address()
  assert(address && typeof address !== 'string')
  await waitForWebSocketReady(
    `ws://127.0.0.1:${address.port}`,
    'http://127.0.0.1:9380',
    { timeoutMs: 1_000 },
  )
  assert.equal(observedOrigin, 'http://127.0.0.1:9380')
})

test('cleanupEnvironment terminates owned children and removes only default data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'local-acceptance-test-'))
  await mkdir(join(root, 'data'))
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  })
  children.push(child)

  await cleanupEnvironment({ children: [child], root, keepData: false, stopTimeoutMs: 1_000 })
  assert.notEqual(child.exitCode ?? child.signalCode, null)
  await assert.rejects(stat(root), { code: 'ENOENT' })

  const keptRoot = await mkdtemp(join(tmpdir(), 'local-acceptance-kept-test-'))
  await cleanupEnvironment({ children: [], root: keptRoot, keepData: true, stopTimeoutMs: 1_000 })
  assert.equal((await stat(keptRoot)).isDirectory(), true)
})
