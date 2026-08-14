import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url))
const serverRoot = join(repositoryRoot, 'server')
const daemonRoot = join(repositoryRoot, 'daemon')
const webappRoot = join(repositoryRoot, 'webapp')
const serverUrl = 'http://127.0.0.1:9630'
const daemonUrl = 'http://127.0.0.1:9690'
const webappUrl = 'http://127.0.0.1:9380'
const readinessTimeoutMs = 30_000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function parseArguments(argv) {
  let keepData = false
  for (const argument of argv) {
    if (argument === '--keep-data') keepData = true
    else throw new Error(`Unknown argument: ${argument}`)
  }
  return { keepData }
}

export function assertServerHealth(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== 'ready,service,version' ||
    value.service !== 'beecodeai-server' ||
    typeof value.version !== 'string' ||
    value.version.length === 0 ||
    value.ready !== true
  ) {
    throw new Error('Server health response is not canonical')
  }
  return value
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => child.once('exit', resolve))
}

async function stopChild(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  let timer
  await Promise.race([
    waitForExit(child),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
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
}) {
  const errors = []
  for (const child of [...children].reverse()) {
    try {
      await stopChild(child, stopTimeoutMs)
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

function requireFromServer() {
  return createRequire(join(serverRoot, 'package.json'))
}

export function waitForWebSocketReady(url, origin, { timeoutMs = readinessTimeoutMs } = {}) {
  const { WebSocket } = requireFromServer()('ws')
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
      else reject(new Error(`${command} failed with ${code === null ? `signal ${signal}` : `exit ${code}`}`))
    })
  })
}

async function assertPortAvailable(port) {
  await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => server.close((error) => (error ? reject(error) : resolve())))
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

async function waitForServer() {
  return waitUntil('Server', async () => assertServerHealth(await postRpc(serverUrl, 'server/health', {})))
}

async function waitForComputer(computerId) {
  return waitUntil('Daemon register/online', async () => {
    const status = await postRpc(serverUrl, 'computer/status', { computerId })
    if (status?.ok !== true || status.computerId !== computerId) {
      throw new Error('computer/status response does not match the created Computer')
    }
    return status
  })
}

async function waitForWebapp() {
  return waitUntil('Webapp', async () => {
    const response = await fetch(webappUrl)
    if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) {
      throw new Error(`Webapp returned ${response.status}`)
    }
  })
}

function startProduct(entry, { cwd, env, args = [] }) {
  return spawn(process.execPath, [entry, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'inherit',
    shell: false,
  })
}

async function buildProducts() {
  for (const directory of ['server', 'daemon', 'webapp']) {
    await rm(join(repositoryRoot, directory, 'dist'), { recursive: true, force: true })
    await runCommand('npm', ['--prefix', directory, 'run', 'build'], { cwd: repositoryRoot })
  }
}

async function createIsolation() {
  const root = await mkdtemp(join(tmpdir(), 'beecodeai-local-acceptance-'))
  await chmod(root, 0o700)
  await mkdir(join(root, 'attachments'), { mode: 0o700 })
  await mkdir(join(root, 'daemon'), { mode: 0o700 })
  await mkdir(join(root, 'home'), { mode: 0o700 })
  return root
}

function viteEntry() {
  const requireFromWebapp = createRequire(join(webappRoot, 'package.json'))
  return join(dirname(requireFromWebapp.resolve('vite/package.json')), 'bin/vite.js')
}

export async function runLocalAcceptance(argv = process.argv.slice(2)) {
  const { keepData } = parseArguments(argv)
  const children = []
  let isolationRoot = null
  let stopping = false
  let cleanupPromise = null

  const cleanup = () => {
    if (!cleanupPromise) {
      stopping = true
      cleanupPromise = cleanupEnvironment({ children, root: isolationRoot, keepData })
    }
    return cleanupPromise
  }

  const exitAfterCleanup = (code) => {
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
    await Promise.all([9630, 9690, 9380].map(assertPortAvailable))
    await buildProducts()
    isolationRoot = await createIsolation()

    const server = startProduct(join(serverRoot, 'dist/index.js'), {
      cwd: serverRoot,
      env: {
        BEECODEAI_SERVER_ENV: 'acceptance',
        BEECODEAI_SERVER_HOST: '127.0.0.1',
        BEECODEAI_SERVER_PORT: '9630',
        BEECODEAI_SERVER_PUBLIC_URL: serverUrl,
        BEECODEAI_SERVER_DB_PATH: join(isolationRoot, 'server.db'),
        BEECODEAI_SERVER_ATTACHMENT_DIR: join(isolationRoot, 'attachments'),
      },
    })
    children.push(server)
    await waitForServer()

    const created = await postRpc(serverUrl, 'computer/create', {
      displayName: 'Local acceptance computer',
    })
    if (typeof created?.computerId !== 'string' || !created.computerId) {
      throw new Error('computer/create returned an invalid computerId')
    }
    await writeFile(
      join(isolationRoot, 'daemon', 'daemon-config.json'),
      `${JSON.stringify({ computerId: created.computerId, serverUrl })}\n`,
      { mode: 0o600, flag: 'wx' },
    )

    const daemon = startProduct(join(daemonRoot, 'dist/index.js'), {
      cwd: daemonRoot,
      env: {
        BEECODEAI_ENV: 'v6',
        BEECODEAI_DIR: join(isolationRoot, 'daemon'),
        HOME: join(isolationRoot, 'home'),
        HOST: '127.0.0.1',
      },
    })
    children.push(daemon)
    await waitForComputer(created.computerId)

    const webapp = startProduct(viteEntry(), {
      cwd: webappRoot,
      env: {},
      args: ['preview', '--host', '127.0.0.1', '--port', '9380', '--strictPort'],
    })
    children.push(webapp)
    await waitForWebapp()
    await waitForWebSocketReady('ws://127.0.0.1:9630/api/ws/stream', webappUrl)

    for (const [name, child] of [
      ['Server', server],
      ['Daemon', daemon],
      ['Webapp', webapp],
    ]) {
      child.once('exit', (code, signal) => {
        if (!stopping) {
          console.error(`${name} exited unexpectedly (${code === null ? signal : code})`)
          exitAfterCleanup(1)
        }
      })
    }

    console.log('\nLocal acceptance environment is ready')
    console.log(`Webapp: ${webappUrl}`)
    console.log(`Server:  ${serverUrl}`)
    console.log(`Daemon:  ${daemonUrl}`)
    console.log(`Data:    ${isolationRoot}${keepData ? ' (kept on stop)' : ' (removed on stop)'}`)
    console.log(`Stop:    Ctrl-C or kill -TERM ${process.pid}`)

    await new Promise(() => {})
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
