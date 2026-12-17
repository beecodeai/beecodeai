import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import process from 'node:process'
import { afterEach, test } from 'node:test'
import { WebSocketServer } from 'ws'
import {
  acceptanceLoginLine,
  assertDaemonStatus,
  assertServerHealth,
  buildAcceptanceLoginUrl,
  buildDaemonRuntimeConfiguration,
  buildNetworkMarker,
  buildReadyMarker,
  buildServerRuntimeConfiguration,
  resolveAcceptanceNetwork,
  waitForWebSocketReady,
} from '../environment/public.mjs'
import { buildDatabaseName } from '../environment/database.mjs'
import { cleanupPreservingError } from '../environment/local-environment.mjs'

const servers = []
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(() => resolve()))),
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
    daemonBindHost: '0.0.0.0',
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
        BEECODEAI_SERVER_ARTIFACTS_DIR: '/tmp/acceptance/artifacts',
        BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR: '/tmp/acceptance/artifacts-cache',
        BEECODEAI_SERVER_BOOTSTRAP_CODE: 'accept01',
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
        '--bypass-lock',
      ],
    },
  )
  assert.deepEqual(buildDaemonRuntimeConfiguration(network, '/tmp/acceptance', 'computer-1'), {
    command: 'bun',
    config: 'computer-1',
    entryArgs: ['dist/index.js'],
    env: {
      BEECODEAI_ENV: 'acceptance',
      BEECODEAI_DIR: '/tmp/acceptance/daemon',
      HOST: '127.0.0.1',
      PORT: '20002',
      BEECODEAI_PORT: '20002',
      BEECODEAI_IDLE_TIMEOUT_MS: process.env.BEECODEAI_IDLE_TIMEOUT_MS ?? '300000',
      BEECODEAI_DISK_WARNING_PERCENT: process.env.BEECODEAI_DISK_WARNING_PERCENT ?? '90',
    },
  })
  const databaseName = buildDatabaseName('acceptance')
  assert.equal(
    buildNetworkMarker(network, '/tmp/acceptance', databaseName),
    `LOCAL_ACCEPTANCE_NETWORK {"serverUrl":"http://127.0.0.1:20001","daemonUrl":"http://127.0.0.1:20002","webappUrl":"http://127.0.0.1:20003","serverPort":20001,"daemonPort":20002,"webappPort":20003,"dataRoot":"/tmp/acceptance","databaseName":"${databaseName}"}`,
  )
  assert.equal(
    buildReadyMarker(network, '/tmp/acceptance', databaseName),
    `LOCAL_ACCEPTANCE_READY {"serverUrl":"http://127.0.0.1:20001","daemonUrl":"http://127.0.0.1:20002","webappUrl":"http://127.0.0.1:20003","serverPort":20001,"daemonPort":20002,"webappPort":20003,"dataRoot":"/tmp/acceptance","databaseName":"${databaseName}"}`,
  )
})

test('acceptanceLoginLine builds the prefilled login link only for interactive runs', () => {
  const credentials = {
    account: 'acceptance-admin@example.test',
    password: 'acceptance-password',
  }
  const expected =
    'http://127.0.0.1:20003/#/login?acceptance_account=acceptance-admin%40example.test&acceptance_password=acceptance-password'
  assert.equal(buildAcceptanceLoginUrl('http://127.0.0.1:20003', credentials), expected)
  assert.equal(
    acceptanceLoginLine({ deferComputer: true }, 'http://127.0.0.1:20003', credentials),
    null,
  )
  assert.equal(
    acceptanceLoginLine({ deferComputer: false }, 'http://127.0.0.1:20003', credentials),
    `Login:   ${expected}`,
  )
})

test('assertServerHealth accepts only the canonical readiness response', () => {
  assert.deepEqual(
    assertServerHealth({
      service: 'beecodeai-server',
      buildId: '20260816051456-6a335a4155d9',
      deployment: 'v7',
      ready: true,
      initialized: false,
      giteaEnabled: false,
      serverId: null,
      search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
    }),
    {
      service: 'beecodeai-server',
      buildId: '20260816051456-6a335a4155d9',
      deployment: 'v7',
      ready: true,
      initialized: false,
      giteaEnabled: false,
      serverId: null,
      search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
    },
  )
  assert.equal(
    assertServerHealth({
      service: 'beecodeai-server',
      deployment: null,
      ready: true,
      initialized: true,
      giteaEnabled: true,
      serverId: '0123456789abcdef0123456789abcdef',
      search: { state: 'unavailable', pendingDocuments: 0, oldestPendingAt: null },
    }).initialized,
    true,
  )
  assert.throws(
    () =>
      assertServerHealth({
        service: 'beecodeai-server',
        deployment: null,
        ready: true,
        initialized: true,
        giteaEnabled: false,
        serverId: '',
        search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
      }),
    /Server health response is not canonical/,
  )
  assert.throws(
    () =>
      assertServerHealth({
        service: 'beecodeai-server',
        deployment: null,
        ready: true,
        initialized: true,
        giteaEnabled: false,
        serverId: 'x'.repeat(65),
        search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
      }),
    /Server health response is not canonical/,
  )
  assert.throws(
    () =>
      assertServerHealth({
        service: 'beecodeai-server',
        deployment: null,
        ready: true,
        initialized: true,
        giteaEnabled: false,
        serverId: null,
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

test('waitForWebSocketReady requires a Human Session and sends both subprotocols', async () => {
  let observedOrigin = null
  let observedProtocols = null
  const httpServer = createHttpServer()
  const wss = new WebSocketServer({
    server: httpServer,
    verifyClient: ({ req }) =>
      req.headers['sec-websocket-protocol'] ===
      'beecodeai.session,beecodeai.token.acceptance-token',
  })
  servers.push(wss, httpServer)
  wss.on('connection', (socket, request) => {
    observedOrigin = request.headers.origin
    observedProtocols = request.headers['sec-websocket-protocol']
    socket.on('message', (raw) => {
      if (JSON.parse(raw.toString()).type === 'ping') socket.send(JSON.stringify({ type: 'pong' }))
    })
  })
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
  const address = httpServer.address()
  assert(address && typeof address !== 'string')
  await assert.rejects(
    waitForWebSocketReady(`ws://127.0.0.1:${address.port}`, 'http://127.0.0.1:9380', {
      timeoutMs: 1_000,
    }),
  )
  await waitForWebSocketReady(`ws://127.0.0.1:${address.port}`, 'http://127.0.0.1:9380', {
    timeoutMs: 1_000,
    token: 'acceptance-token',
  })
  assert.equal(observedOrigin, 'http://127.0.0.1:9380')
  assert.equal(observedProtocols, 'beecodeai.session,beecodeai.token.acceptance-token')
})

test('buildProducts does not inject a Web-only asset base', async () => {
  const { buildProductEnvironment } = await import('../environment/product-config.mjs')
  assert.equal(buildProductEnvironment('server').BEECODEAI_WEB_BASE, undefined)
  assert.equal(buildProductEnvironment('daemon').BEECODEAI_WEB_BASE, undefined)
  assert.equal(buildProductEnvironment('webapp').BEECODEAI_WEB_BASE, undefined)
})

test('cleanupPreservingError 保留原始错误，cleanup 异常只记日志', async () => {
  const logged = []
  const originalError = new Error('EADDRNOTAVAIL')
  const originalConsoleError = console.error
  console.error = (...args) => logged.push(args)
  try {
    await assert.rejects(
      cleanupPreservingError(async () => {
        throw new Error('cleanup boom')
      }, originalError),
      (error) => error === originalError,
    )
  } finally {
    console.error = originalConsoleError
  }
  assert.equal(logged.length, 1)
})
