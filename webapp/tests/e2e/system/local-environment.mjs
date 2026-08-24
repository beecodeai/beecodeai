import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { WebSocket } from 'ws'
import { startOwnedProcess, stopOwnedProcess } from '../process-tree.mjs'

const webappRoot = fileURLToPath(new URL('../../../', import.meta.url))
const repositoryRoot = dirname(webappRoot)
const serverRoot = join(repositoryRoot, 'server')
const daemonRoot = join(repositoryRoot, 'daemon')
const readinessTimeoutMs = 30_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function reserveLoopbackPort() {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Loopback port reservation returned no TCP port')))
        return
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
}

export function parseArguments(argv) {
  const result = {
    keepData: false,
    host: '127.0.0.1',
    serverPort: undefined,
    daemonPort: undefined,
    webappPort: undefined,
    deferComputer: false,
  }
  const seen = new Set()
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]
    if (argument === '--keep-data') {
      result.keepData = true
      continue
    }
    if (argument === '--defer-computer') {
      result.deferComputer = true
      continue
    }
    const option = {
      '--host': ['host', 'Host'],
      '--server-port': ['serverPort', 'server port'],
      '--daemon-port': ['daemonPort', 'daemon port'],
      '--webapp-port': ['webappPort', 'webapp port'],
    }[argument]
    if (!option) throw new Error(`Unknown argument: ${argument}`)
    const [key, label] = option
    if (seen.has(key)) throw new Error(`${label} may be specified only once`)
    const value = argv[++index]
    if (value === undefined || value.startsWith('--'))
      throw new Error(`${argument} requires a value`)
    seen.add(key)
    if (key === 'host') result.host = value
    else {
      const port = Number(value)
      if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`${label} must be an integer from 1 to 65535`)
      }
      result[key] = port
    }
  }
  const explicitPorts = [result.serverPort, result.daemonPort, result.webappPort].filter(
    (port) => port !== undefined,
  )
  if (new Set(explicitPorts).size !== explicitPorts.length) {
    throw new Error('Service ports must be distinct')
  }
  return result
}

export async function resolveAcceptanceNetwork(options, reservePort = reserveLoopbackPort) {
  const usedPorts = new Set(
    [options.serverPort, options.daemonPort, options.webappPort].filter(
      (port) => port !== undefined,
    ),
  )
  const selectPort = async (explicitPort) => {
    if (explicitPort !== undefined) return explicitPort
    for (;;) {
      const port = await reservePort()
      if (usedPorts.has(port)) continue
      usedPorts.add(port)
      return port
    }
  }
  const serverPort = await selectPort(options.serverPort)
  const daemonPort = await selectPort(options.daemonPort)
  const webappPort = await selectPort(options.webappPort)
  const loopback = options.host === '127.0.0.1'
  return {
    publicHost: options.host,
    serverBindHost: loopback ? '127.0.0.1' : '0.0.0.0',
    daemonBindHost: '127.0.0.1',
    serverPort,
    daemonPort,
    webappPort,
    serverUrl: `http://${options.host}:${serverPort}`,
    daemonServerUrl: `http://127.0.0.1:${serverPort}`,
    daemonUrl: `http://127.0.0.1:${daemonPort}`,
    webappUrl: `http://${options.host}:${webappPort}`,
    webSocketUrl: `ws://127.0.0.1:${serverPort}/api/ws/stream`,
  }
}

export function buildServerRuntimeConfiguration(network, isolationRoot, databaseUrl) {
  return {
    env: {
      BEECODEAI_SERVER_ENV: 'acceptance',
      BEECODEAI_SERVER_HOST: network.serverBindHost,
      BEECODEAI_SERVER_PORT: String(network.serverPort),
      BEECODEAI_SERVER_PUBLIC_URL: network.serverUrl,
      BEECODEAI_SERVER_DATABASE_URL: databaseUrl,
      BEECODEAI_SERVER_DATABASE_POOL_MAX: '2',
      BEECODEAI_SERVER_ATTACHMENT_DIR: join(isolationRoot, 'attachments'),
    },
    viteEnv: {
      BEECODEAI_ACCEPTANCE_SERVER_URL: network.daemonServerUrl,
    },
    viteArgs: [
      'preview',
      '--config',
      'tests/e2e/system/vite-preview.config.mjs',
      '--host',
      network.publicHost,
      '--port',
      String(network.webappPort),
      '--strictPort',
    ],
  }
}

export function buildDaemonRuntimeConfiguration(network, isolationRoot, computerId) {
  return {
    command: 'bun',
    config: { computerId, serverUrl: network.daemonServerUrl },
    entryArgs: ['dist/index.js'],
    env: {
      BEECODEAI_ENV: 'acceptance',
      BEECODEAI_DIR: join(isolationRoot, 'daemon'),
      HOME: join(isolationRoot, 'home'),
      HOST: network.daemonBindHost,
      PORT: String(network.daemonPort),
      BEECODEAI_PORT: String(network.daemonPort),
    },
  }
}

export function buildReadyMarker(network, dataRoot) {
  return `LOCAL_ACCEPTANCE_READY ${JSON.stringify({
    serverUrl: network.serverUrl,
    daemonUrl: network.daemonUrl,
    webappUrl: network.webappUrl,
    serverPort: network.serverPort,
    daemonPort: network.daemonPort,
    webappPort: network.webappPort,
    dataRoot,
  })}`
}

function isCanonicalBuildId(value) {
  if (typeof value !== 'string' || !/^\d{14}-[0-9a-f]{12}$/.test(value)) return false
  const year = Number(value.slice(0, 4))
  const month = Number(value.slice(4, 6))
  const day = Number(value.slice(6, 8))
  const hour = Number(value.slice(8, 10))
  const minute = Number(value.slice(10, 12))
  const second = Number(value.slice(12, 14))
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  )
}

export function assertDaemonStatus(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.status !== 'ok' ||
    value.env !== 'acceptance' ||
    'version' in value ||
    (value.buildId !== undefined && !isCanonicalBuildId(value.buildId))
  ) {
    throw new Error('Daemon status is not acceptance-ready')
  }
  return value
}

export function assertServerHealth(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    !['ready,search,service', 'buildId,ready,search,service'].includes(
      Object.keys(value).sort().join(','),
    ) ||
    value.service !== 'beecodeai-server' ||
    value.ready !== true ||
    (value.buildId !== undefined && !isCanonicalBuildId(value.buildId)) ||
    !value.search ||
    typeof value.search !== 'object' ||
    Array.isArray(value.search) ||
    !['oldestPendingAt,pendingDocuments,state'].includes(
      Object.keys(value.search).sort().join(','),
    ) ||
    !['normal', 'degraded', 'rebuilding', 'unavailable'].includes(value.search.state) ||
    !Number.isSafeInteger(value.search.pendingDocuments) ||
    value.search.pendingDocuments < 0 ||
    (value.search.oldestPendingAt !== null &&
      (!Number.isSafeInteger(value.search.oldestPendingAt) || value.search.oldestPendingAt < 0))
  ) {
    throw new Error('Server health response is not canonical')
  }
  return value
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => child.once('exit', resolve))
}

function signalChild(child, signal) {
  if (child.processGroup === true && child.pid) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error
    }
  }
  child.kill(signal)
}

async function stopChild(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return
  signalChild(child, 'SIGTERM')
  let timer
  await Promise.race([
    waitForExit(child),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) signalChild(child, 'SIGKILL')
        void waitForExit(child).then(resolve)
      }, timeoutMs)
    }),
  ])
  if (timer) clearTimeout(timer)
}

export async function cleanupEnvironment({
  children,
  root,
  keepData,
  stopTimeoutMs = 5_000,
  ports = [],
  cleanupDatabase,
}) {
  const errors = []
  for (const child of [...children].reverse()) {
    try {
      if (child.processGroup === true) await stopOwnedProcess(child, stopTimeoutMs)
      else await stopChild(child, stopTimeoutMs)
    } catch (error) {
      errors.push(error)
    }
  }
  for (const port of ports) {
    try {
      await assertPortAvailable(port)
    } catch (error) {
      errors.push(error)
    }
  }
  if (!keepData && cleanupDatabase) {
    try {
      await cleanupDatabase()
    } catch (error) {
      errors.push(error)
    }
  }
  if (root && !keepData) {
    try {
      await rm(root, { recursive: true, force: true })
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'Local acceptance cleanup failed')
}

export function waitForWebSocketReady(url, origin, { timeoutMs = readinessTimeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { origin })
    const timer = setTimeout(() => {
      socket.terminate()
      reject(new Error('WebSocket readiness deadline exceeded'))
    }, timeoutMs)
    const fail = (error) => {
      clearTimeout(timer)
      socket.terminate()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    socket.once('error', fail)
    socket.once('open', () => socket.send(JSON.stringify({ type: 'ping' })))
    socket.on('message', (raw) => {
      let message
      try {
        message = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (message?.type !== 'pong') return
      clearTimeout(timer)
      socket.off('error', fail)
      socket.close()
      resolve()
    })
  })
}

function runCommand(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else
        reject(
          new Error(
            `${command} failed with ${code === null ? `signal ${signal}` : `exit ${code}`}`,
          ),
        )
    })
  })
}

export async function assertPortAvailable(port) {
  await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  })
}

async function postRpc(baseUrl, method, params) {
  const response = await fetch(`${baseUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  let body
  try {
    body = await response.json()
  } catch {
    throw new Error(`${method} returned a non-JSON response (${response.status})`)
  }
  if (!response.ok) {
    const code = typeof body?.code === 'string' ? ` ${body.code}` : ''
    throw new Error(`${method} failed with ${response.status}${code}`)
  }
  return body
}

async function waitUntil(label, operation, timeoutMs = readinessTimeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError = new Error(`${label} is not ready`)
  do {
    try {
      return await operation()
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
    await sleep(100)
  } while (Date.now() < deadline)
  throw new Error(`${label} readiness deadline exceeded: ${lastError.message}`)
}

async function waitForServer(network) {
  return waitUntil('Server', async () =>
    assertServerHealth(await postRpc(network.daemonServerUrl, 'server/health', {})),
  )
}

async function waitForDaemon(network) {
  return waitUntil('Daemon', async () => {
    const response = await fetch(`${network.daemonUrl}/api/daemon/status`)
    if (!response.ok) throw new Error(`Daemon returned ${response.status}`)
    const url = new URL(response.url)
    if (Number(url.port) !== network.daemonPort) {
      throw new Error('Daemon status response port does not match the assigned port')
    }
    return assertDaemonStatus(await response.json())
  })
}

async function waitForComputer(network, computerId) {
  return waitUntil('Daemon register/online', async () => {
    const status = await postRpc(network.daemonServerUrl, 'computer/status', { computerId })
    if (status?.ok !== true || status.computerId !== computerId) {
      throw new Error('computer/status response does not match the created Computer')
    }
    return status
  })
}

async function waitForWebapp(network) {
  return waitUntil('Webapp', async () => {
    const response = await fetch(network.webappUrl)
    if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) {
      throw new Error(`Webapp returned ${response.status}`)
    }
  })
}

function startProduct(args, { command = 'npm', cwd, env }) {
  const child = startOwnedProcess(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    shell: false,
    detached: true,
  })
  return child
}

export function buildAcceptanceLoginProfile(path) {
  return `export PATH="$PATH":'${path.replaceAll("'", `'"'"'`)}'\n`
}

export function buildProductEnvironment(_directory) {
  return { ...process.env }
}

export async function buildProducts() {
  for (const [directory, root] of [
    ['server', serverRoot],
    ['daemon', daemonRoot],
    ['webapp', webappRoot],
  ]) {
    await runCommand('npm', ['run', 'build'], {
      cwd: root,
      env: buildProductEnvironment(directory),
    })
  }
}

async function createIsolation() {
  const root = await mkdtemp(join(tmpdir(), 'beecodeai-local-acceptance-'))
  await chmod(root, 0o700)
  await mkdir(join(root, 'attachments'), { mode: 0o700 })
  await mkdir(join(root, 'daemon'), { mode: 0o700 })
  const home = join(root, 'home')
  await mkdir(home, { mode: 0o700 })
  if (!process.env.PATH) throw new Error('Acceptance host PATH is missing')
  await writeFile(join(home, '.profile'), buildAcceptanceLoginProfile(process.env.PATH), {
    mode: 0o600,
    flag: 'wx',
  })
  return root
}

export function buildNetworkMarker(network, dataRoot) {
  return `LOCAL_ACCEPTANCE_NETWORK ${JSON.stringify({
    serverUrl: network.serverUrl,
    daemonUrl: network.daemonUrl,
    webappUrl: network.webappUrl,
    serverPort: network.serverPort,
    daemonPort: network.daemonPort,
    webappPort: network.webappPort,
    dataRoot,
  })}`
}

export function readDeferredComputerId(input, { timeoutMs = readinessTimeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    let text = ''
    let settled = false
    let timer
    const cleanup = () => {
      clearTimeout(timer)
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('error', onError)
      input.pause?.()
    }
    const finish = (operation) => {
      if (settled) return
      settled = true
      cleanup()
      operation()
    }
    const fail = (error) => finish(() => reject(error))
    const onData = (chunk) => {
      text += chunk.toString()
      if (Buffer.byteLength(text) > 257) fail(new Error('Deferred Computer ID is invalid'))
    }
    const onEnd = () => {
      if (text.length === 0) return fail(new Error('Deferred input ended before a Computer ID'))
      if (!text.endsWith('\n') || text.slice(0, -1).includes('\n')) {
        return fail(new Error('Deferred input must contain exactly one Computer ID'))
      }
      const computerId = Number(text.slice(0, -1))
      if (!Number.isSafeInteger(computerId) || computerId <= 0) {
        return fail(new Error('Deferred Computer ID is invalid'))
      }
      finish(() => resolve(computerId))
    }
    const onError = (error) => fail(error instanceof Error ? error : new Error(String(error)))
    timer = setTimeout(() => fail(new Error('Deferred Computer ID deadline exceeded')), timeoutMs)
    input.on('data', onData)
    input.once('end', onEnd)
    input.once('error', onError)
    input.resume?.()
  })
}

export async function prepareComputerIdentity({
  deferComputer,
  input,
  createComputer,
  getComputer,
}) {
  if (!deferComputer) {
    const created = await createComputer()
    if (!Number.isSafeInteger(created?.computerId) || created.computerId <= 0) {
      throw new Error('computer/create returned an invalid computerId')
    }
    return created.computerId
  }
  const computerId = await readDeferredComputerId(input)
  const existing = await getComputer(computerId)
  if (existing?.id !== computerId) {
    throw new Error('Deferred Computer ID does not match Server state')
  }
  return computerId
}

function acceptanceDatabaseUrl(databaseName) {
  const base = process.env.PG17_APP_DATABASE_URL
  if (!base) throw new Error('PG17_APP_DATABASE_URL is required for local acceptance')
  const url = new URL(base)
  url.pathname = `/${databaseName}`
  return url.toString()
}

async function provisionAcceptanceDatabase(action, databaseName) {
  await runCommand(
    'npm',
    ['run', 'db:provision', '--', action, 'run', databaseName.slice('beecodeai_test_r'.length)],
    {
      cwd: serverRoot,
      env: process.env,
    },
  )
}

export async function startLocalAcceptanceEnvironment(
  options,
  { build = true, onWebSetupReady } = {},
) {
  const children = []
  let isolationRoot = null
  let stopping = false
  let cleanupPromise = null
  let network
  let databaseName = null

  const cleanup = () => {
    if (!cleanupPromise) {
      stopping = true
      cleanupPromise = cleanupEnvironment({
        children,
        root: isolationRoot,
        keepData: options.keepData,
        ports: network ? [network.serverPort, network.daemonPort, network.webappPort] : [],
        cleanupDatabase:
          databaseName && !options.keepData
            ? () => provisionAcceptanceDatabase('drop', databaseName)
            : undefined,
      })
    }
    return cleanupPromise
  }

  try {
    if (build) await buildProducts()
    network = await resolveAcceptanceNetwork(options)
    await Promise.all(
      [network.serverPort, network.daemonPort, network.webappPort].map(assertPortAvailable),
    )
    isolationRoot = await createIsolation()
    databaseName = `beecodeai_test_r${randomUUID().replaceAll('-', '').slice(0, 12)}`
    await provisionAcceptanceDatabase('create', databaseName)

    const serverRuntime = buildServerRuntimeConfiguration(
      network,
      isolationRoot,
      acceptanceDatabaseUrl(databaseName),
    )
    const server = startProduct(['run', 'start:production'], {
      cwd: serverRoot,
      env: serverRuntime.env,
    })
    children.push(server)
    await waitForServer(network)

    const webapp = startProduct(['run', 'preview', '--', ...serverRuntime.viteArgs.slice(1)], {
      cwd: webappRoot,
      env: serverRuntime.viteEnv,
    })
    children.push(webapp)
    await waitForWebapp(network)
    await waitForWebSocketReady(network.webSocketUrl, network.webappUrl)
    await onWebSetupReady?.({ network, root: isolationRoot })

    const computerId = await prepareComputerIdentity({
      deferComputer: options.deferComputer,
      input: process.stdin,
      createComputer: () =>
        postRpc(network.daemonServerUrl, 'computer/create', {
          name: 'Local acceptance computer',
        }),
      getComputer: (id) => postRpc(network.daemonServerUrl, 'computer/get', { id }),
    })

    const daemonRuntime = buildDaemonRuntimeConfiguration(network, isolationRoot, computerId)
    await writeFile(
      join(isolationRoot, 'daemon', 'daemon-config.json'),
      `${JSON.stringify(daemonRuntime.config)}\n`,
      { mode: 0o600, flag: 'wx' },
    )
    const daemon = startProduct(daemonRuntime.entryArgs, {
      command: daemonRuntime.command,
      cwd: daemonRoot,
      env: daemonRuntime.env,
    })
    children.push(daemon)
    await waitForDaemon(network)
    await waitForComputer(network, computerId)

    let rejectUnexpectedExit
    const unexpectedExit = new Promise((_, reject) => {
      rejectUnexpectedExit = reject
    })
    for (const [name, child] of [
      ['Server', server],
      ['Daemon', daemon],
      ['Webapp', webapp],
    ]) {
      child.once('exit', (code, signal) => {
        if (!stopping)
          rejectUnexpectedExit(
            new Error(`${name} exited unexpectedly (${code === null ? signal : code})`),
          )
      })
    }
    return { network, computerId, root: isolationRoot, children, cleanup, unexpectedExit }
  } catch (error) {
    await cleanup()
    throw error
  }
}

export async function runLocalAcceptance(argv = process.argv.slice(2)) {
  const options = parseArguments(argv)
  let environment
  let environmentPromise
  let cleanupPromise
  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = environment
        ? environment.cleanup()
        : (environmentPromise?.then(
            (started) => started.cleanup(),
            () => undefined,
          ) ?? Promise.resolve())
    }
    return cleanupPromise
  }
  const exitAfterCleanup = (code) => {
    if (!environment && environmentPromise) {
      process.stdin.destroy(new Error('Deferred Computer handoff interrupted by shutdown'))
    }
    void cleanup().then(
      () => process.exit(code),
      (error) => {
        console.error(error)
        process.exit(1)
      },
    )
  }
  process.once('SIGINT', () => exitAfterCleanup(130))
  process.once('SIGTERM', () => exitAfterCleanup(143))

  try {
    environmentPromise = startLocalAcceptanceEnvironment(options, {
      onWebSetupReady: options.deferComputer
        ? ({ network, root }) => {
            console.log('\nLocal acceptance web setup is ready')
            console.log(`Webapp: ${network.webappUrl}`)
            console.log(`Server:  ${network.serverUrl}`)
            console.log(
              `Data:    ${root}${options.keepData ? ' (kept on stop)' : ' (removed on stop)'}`,
            )
            console.log(buildNetworkMarker(network, root))
          }
        : undefined,
    })
    environment = await environmentPromise
    const { network, root } = environment
    console.log('\nLocal acceptance environment is ready')
    console.log(`Webapp: ${network.webappUrl}`)
    console.log(`Server:  ${network.serverUrl}`)
    console.log(`Daemon:  ${network.daemonUrl}`)
    console.log(`Data:    ${root}${options.keepData ? ' (kept on stop)' : ' (removed on stop)'}`)
    console.log(`Stop:    Ctrl-C or kill -TERM ${process.pid}`)
    console.log(buildReadyMarker(network, root))
    await environment.unexpectedExit
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    await cleanup()
    throw error
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runLocalAcceptance().catch(() => {
    process.exitCode = 1
  })
}
