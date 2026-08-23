import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, stat } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, test } from 'node:test'
import { WebSocketServer } from 'ws'
import {
  assertDaemonStatus,
  assertServerHealth,
  buildAcceptanceLoginProfile,
  buildDaemonRuntimeConfiguration,
  buildNetworkMarker,
  buildReadyMarker,
  buildServerRuntimeConfiguration,
  cleanupEnvironment,
  parseArguments,
  prepareComputerIdentity,
  readDeferredComputerId,
  resolveAcceptanceNetwork,
  waitForWebSocketReady,
} from './local-environment.mjs'

const servers = []
const children = []

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(() => resolve()))),
  )
})

test('parseArguments defaults every service port to random loopback', () => {
  assert.deepEqual(parseArguments([]), {
    keepData: false,
    host: '127.0.0.1',
    serverPort: undefined,
    daemonPort: undefined,
    webappPort: undefined,
    deferComputer: false,
  })
})

test('parseArguments accepts explicit host and independent service ports', () => {
  assert.deepEqual(
    parseArguments([
      '--keep-data',
      '--host',
      '192.0.2.10',
      '--server-port',
      '16301',
      '--daemon-port',
      '16901',
      '--webapp-port',
      '13801',
    ]),
    {
      keepData: true,
      host: '192.0.2.10',
      serverPort: 16301,
      daemonPort: 16901,
      webappPort: 13801,
      deferComputer: false,
    },
  )
})

test('parseArguments accepts deferred Computer handoff without changing other defaults', () => {
  assert.deepEqual(parseArguments(['--defer-computer']), {
    keepData: false,
    host: '127.0.0.1',
    serverPort: undefined,
    daemonPort: undefined,
    webappPort: undefined,
    deferComputer: true,
  })
})

test('readDeferredComputerId accepts one ID and rejects deadline, EOF, duplicate and oversized input', async () => {
  assert.equal(await readDeferredComputerId(Readable.from(['17\n'])), 17)
  const pending = new PassThrough()
  await assert.rejects(readDeferredComputerId(pending, { timeoutMs: 5 }), /deadline exceeded/)
  pending.destroy()
  await assert.rejects(readDeferredComputerId(Readable.from([])), /ended before a Computer ID/)
  await assert.rejects(readDeferredComputerId(Readable.from(['17\n18\n'])), /exactly one/)
  await assert.rejects(readDeferredComputerId(Readable.from(['invalid\n'])), /invalid/)
})

test('prepareComputerIdentity preserves default create and validates deferred Server identity', async () => {
  assert.equal(
    await prepareComputerIdentity({
      deferComputer: false,
      input: Readable.from([]),
      createComputer: async () => ({ computerId: 11 }),
      getComputer: async () => assert.fail('default path must not read deferred identity'),
    }),
    11,
  )
  assert.equal(
    await prepareComputerIdentity({
      deferComputer: true,
      input: Readable.from(['12\n']),
      createComputer: async () => assert.fail('deferred path must not create a Computer'),
      getComputer: async (id) => ({ id }),
    }),
    12,
  )
  await assert.rejects(
    prepareComputerIdentity({
      deferComputer: true,
      input: Readable.from(['13\n']),
      createComputer: async () => assert.fail('deferred path must not create a Computer'),
      getComputer: async () => ({ id: 14 }),
    }),
    /does not match Server state/,
  )
})

test('parseArguments rejects unknown, repeated, missing, invalid and duplicate ports', () => {
  assert.throws(() => parseArguments(['--port', '1234']), /Unknown argument: --port/)
  assert.throws(() => parseArguments(['--host']), /--host requires a value/)
  assert.throws(
    () => parseArguments(['--host', 'a', '--host', 'b']),
    /Host may be specified only once/,
  )
  assert.throws(
    () => parseArguments(['--server-port', '0']),
    /server port must be an integer from 1 to 65535/,
  )
  assert.throws(
    () => parseArguments(['--daemon-port', '1.5']),
    /daemon port must be an integer from 1 to 65535/,
  )
  assert.throws(
    () => parseArguments(['--webapp-port', '65536']),
    /webapp port must be an integer from 1 to 65535/,
  )
  assert.throws(
    () => parseArguments(['--server-port', '12000', '--daemon-port', '12000']),
    /Service ports must be distinct/,
  )
})

test('resolveAcceptanceNetwork allocates only unspecified ports and maps LAN binding', async () => {
  const allocated = [21001, 21002]
  const network = await resolveAcceptanceNetwork(
    {
      keepData: false,
      host: '192.0.2.10',
      serverPort: 20001,
      daemonPort: undefined,
      webappPort: undefined,
    },
    async () => allocated.shift(),
  )
  assert.deepEqual(network, {
    publicHost: '192.0.2.10',
    serverBindHost: '0.0.0.0',
    daemonBindHost: '127.0.0.1',
    serverPort: 20001,
    daemonPort: 21001,
    webappPort: 21002,
    serverUrl: 'http://192.0.2.10:20001',
    daemonServerUrl: 'http://127.0.0.1:20001',
    daemonUrl: 'http://127.0.0.1:21001',
    webappUrl: 'http://192.0.2.10:21002',
    webSocketUrl: 'ws://127.0.0.1:20001/api/ws/stream',
  })
  assert.equal(allocated.length, 0)
})

test('resolveAcceptanceNetwork retries a random port that collides with another service', async () => {
  const allocated = [20001, 21001, 21002]
  const network = await resolveAcceptanceNetwork(
    {
      keepData: false,
      host: '127.0.0.1',
      serverPort: 20001,
      daemonPort: undefined,
      webappPort: undefined,
    },
    async () => allocated.shift(),
  )
  assert.deepEqual(
    [network.serverPort, network.daemonPort, network.webappPort],
    [20001, 21001, 21002],
  )
})

test('acceptance login profile preserves the host PATH for external runtimes', () => {
  assert.equal(
    buildAcceptanceLoginProfile("/home/ubuntu/.local/bin:/path/with'quote"),
    "export PATH=\"$PATH\":'/home/ubuntu/.local/bin:/path/with'\"'\"'quote'\n",
  )
})

test('runtime configuration and ready marker use one network value set', () => {
  const network = {
    publicHost: '127.0.0.1',
    serverBindHost: '127.0.0.1',
    daemonBindHost: '127.0.0.1',
    serverPort: 20001,
    daemonPort: 20002,
    webappPort: 20003,
    serverUrl: 'http://127.0.0.1:20001',
    daemonServerUrl: 'http://127.0.0.1:20001',
    daemonUrl: 'http://127.0.0.1:20002',
    webappUrl: 'http://127.0.0.1:20003',
    webSocketUrl: 'ws://127.0.0.1:20001/api/ws/stream',
  }
  assert.deepEqual(
    buildServerRuntimeConfiguration(
      network,
      '/tmp/acceptance',
      'postgresql://app:TEST_ONLY_FAKE_pw@127.0.0.1:5417/beecodeai_test_rabc',
    ),
    {
      env: {
        BEECODEAI_SERVER_ENV: 'acceptance',
        BEECODEAI_SERVER_HOST: '127.0.0.1',
        BEECODEAI_SERVER_PORT: '20001',
        BEECODEAI_SERVER_PUBLIC_URL: 'http://127.0.0.1:20001',
        BEECODEAI_SERVER_DATABASE_URL: 'postgresql://app:TEST_ONLY_FAKE_pw@127.0.0.1:5417/beecodeai_test_rabc',
        BEECODEAI_SERVER_DATABASE_POOL_MAX: '2',
        BEECODEAI_SERVER_ATTACHMENT_DIR: '/tmp/acceptance/attachments',
      },
      viteEnv: {
        BEECODEAI_ACCEPTANCE_SERVER_URL: 'http://127.0.0.1:20001',
      },
      viteArgs: [
        'preview',
        '--config',
        'tests/e2e/system/vite-preview.config.mjs',
        '--host',
        '127.0.0.1',
        '--port',
        '20003',
        '--strictPort',
      ],
    },
  )
  assert.deepEqual(buildDaemonRuntimeConfiguration(network, '/tmp/acceptance', 'computer-1'), {
    command: 'bun',
    config: { computerId: 'computer-1', serverUrl: 'http://127.0.0.1:20001' },
    entryArgs: ['dist/index.js'],
    env: {
      BEECODEAI_ENV: 'acceptance',
      BEECODEAI_DIR: '/tmp/acceptance/daemon',
      HOME: '/tmp/acceptance/home',
      HOST: '127.0.0.1',
      PORT: '20002',
      BEECODEAI_PORT: '20002',
    },
  })
  assert.equal(
    buildNetworkMarker(network, '/tmp/acceptance'),
    'LOCAL_ACCEPTANCE_NETWORK {"serverUrl":"http://127.0.0.1:20001","daemonUrl":"http://127.0.0.1:20002","webappUrl":"http://127.0.0.1:20003","serverPort":20001,"daemonPort":20002,"webappPort":20003,"dataRoot":"/tmp/acceptance"}',
  )
  assert.equal(
    buildReadyMarker(network, '/tmp/acceptance'),
    'LOCAL_ACCEPTANCE_READY {"serverUrl":"http://127.0.0.1:20001","daemonUrl":"http://127.0.0.1:20002","webappUrl":"http://127.0.0.1:20003","serverPort":20001,"daemonPort":20002,"webappPort":20003,"dataRoot":"/tmp/acceptance"}',
  )
})

test('assertServerHealth accepts only the canonical readiness response', () => {
  assert.deepEqual(
    assertServerHealth({
      service: 'beecodeai-server',
      buildId: '20260816051456-6a335a4155d9',
      ready: true,
      search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
    }),
    {
      service: 'beecodeai-server',
      buildId: '20260816051456-6a335a4155d9',
      ready: true,
      search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
    },
  )
  assert.throws(
    () =>
      assertServerHealth({
        service: 'beecodeai-server',
        ready: true,
        search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
        extra: 1,
      }),
    /Server health response is not canonical/,
  )
})

test('assertDaemonStatus accepts only the acceptance direct-entry status', () => {
  assert.deepEqual(
    assertDaemonStatus({
      status: 'ok',
      env: 'acceptance',
      buildId: '20260816051456-6a335a4155d9',
    }),
    {
      status: 'ok',
      env: 'acceptance',
      buildId: '20260816051456-6a335a4155d9',
    },
  )
  assert.throws(
    () => assertDaemonStatus({ status: 'ok', env: 'v6' }),
    /Daemon status is not acceptance-ready/,
  )
  assert.throws(
    () => assertDaemonStatus({ status: 'down', env: 'acceptance' }),
    /Daemon status is not acceptance-ready/,
  )
})

test('waitForWebSocketReady sends the Webapp Origin and requires an application pong', async () => {
  let observedOrigin = null
  const httpServer = createHttpServer()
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
  await waitForWebSocketReady(`ws://127.0.0.1:${address.port}`, 'http://127.0.0.1:9380', {
    timeoutMs: 1_000,
  })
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

test('buildProducts does not inject a Web-only asset base', async () => {
  const { buildProductEnvironment } = await import('./local-environment.mjs')
  assert.equal(buildProductEnvironment('server').BEECODEAI_WEB_BASE, undefined)
  assert.equal(buildProductEnvironment('daemon').BEECODEAI_WEB_BASE, undefined)
  assert.equal(buildProductEnvironment('webapp').BEECODEAI_WEB_BASE, undefined)
})
