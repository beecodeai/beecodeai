import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildDaemonRuntimeConfiguration, buildProductEnvironment } from '../local-acceptance.mjs'

export const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url))
export const serverRoot = join(repositoryRoot, 'server')
export const daemonRoot = join(repositoryRoot, 'daemon')
export const webappRoot = join(repositoryRoot, 'webapp')

export function daemonDatabasePath(root, environment) {
  return join(root, 'daemon', `beecodeai-${environment}.db`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => child.once('exit', resolve))
}

function processGroupExists(processGroupId) {
  try {
    process.kill(-processGroupId, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    throw error
  }
}

async function waitForProcessGroupExit(processGroupId, deadline) {
  while (processGroupExists(processGroupId)) {
    if (Date.now() >= deadline) return false
    await sleep(10)
  }
  return true
}

export async function stopChildProcessGroup(child, timeoutMs = 5_000) {
  const processGroupId = child.pid
  if (!processGroupId || !processGroupExists(processGroupId)) {
    await waitForExit(child)
    return
  }

  try {
    process.kill(-processGroupId, 'SIGTERM')
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error
  }
  if (!(await waitForProcessGroupExit(processGroupId, Date.now() + timeoutMs))) {
    try {
      process.kill(-processGroupId, 'SIGKILL')
    } catch (error) {
      if (error?.code !== 'ESRCH') throw error
    }
    if (!(await waitForProcessGroupExit(processGroupId, Date.now() + timeoutMs))) {
      throw new Error(`process group ${processGroupId} did not exit after SIGKILL`)
    }
  }
  await waitForExit(child)
}

const REQUIRED_CGROUP_CONTROLLERS = ['cpu', 'io', 'memory', 'pids']

async function waitForCgroupEmpty(path, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const events = await readFile(join(path, 'cgroup.events'), 'utf8')
    if (/^populated 0$/m.test(events)) return
    await sleep(10)
  }
  throw new Error(`cgroup ${path} did not reach populated=0`)
}

async function removeCgroupTree(path) {
  const entries = await readdir(path, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory()) await removeCgroupTree(join(path, entry.name))
  }
  await rmdir(path)
}

async function killAndRemoveCgroupTree(path) {
  await writeFile(join(path, 'cgroup.kill'), '1')
  await waitForCgroupEmpty(path)
  await removeCgroupTree(path)
}

export async function createAcceptanceCgroup(name) {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('invalid acceptance cgroup name')
  const membership = await readFile('/proc/self/cgroup', 'utf8')
  const match = membership.match(/^0::(.+)$/m)
  if (!match) throw new Error('cgroup v2 membership is unavailable')
  const parent = dirname(join('/sys/fs/cgroup', match[1]))
  const delegated = new Set(
    (await readFile(join(parent, 'cgroup.subtree_control'), 'utf8')).trim().split(/\s+/),
  )
  for (const controller of REQUIRED_CGROUP_CONTROLLERS) {
    if (!delegated.has(controller)) {
      throw new Error(`parent cgroup does not delegate ${controller}`)
    }
  }

  const root = join(parent, `beecodeai-p2-${name}`)
  const daemon = join(root, 'daemon')
  await mkdir(root)
  try {
    await writeFile(
      join(root, 'cgroup.subtree_control'),
      REQUIRED_CGROUP_CONTROLLERS.map((controller) => `+${controller}`).join(' '),
    )
    await mkdir(daemon)
  } catch (error) {
    await rmdir(daemon).catch(() => undefined)
    await rmdir(root).catch(() => undefined)
    throw error
  }

  return {
    root,
    daemon,
    daemonProcs: join(daemon, 'cgroup.procs'),
    async cleanup() {
      await killAndRemoveCgroupTree(root)
    },
  }
}

async function portAvailable(port) {
  await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => server.close((error) => (error ? reject(error) : resolve())))
  })
}

export async function prepareAcceptanceGitHubHome(
  home,
  {
    sourceGhConfigDir =
      process.env.GH_CONFIG_DIR ?? join(process.env.HOME ?? '', '.config', 'gh'),
    sourceEnv = process.env,
  } = {},
) {
  const targetGhConfigDir = join(home, '.config', 'gh')
  await mkdir(targetGhConfigDir, { recursive: true, mode: 0o700 })
  await writeFile(
    join(targetGhConfigDir, 'hosts.yml'),
    await readFile(join(sourceGhConfigDir, 'hosts.yml')),
    { mode: 0o600, flag: 'wx' },
  )
  const proxy =
    sourceEnv.HTTPS_PROXY ??
    sourceEnv.https_proxy ??
    sourceEnv.HTTP_PROXY ??
    sourceEnv.http_proxy
  await writeFile(
    join(home, '.gitconfig'),
    `[credential "https://github.com"]
	helper =
	helper = !/usr/bin/gh auth git-credential
${proxy ? `[http]\n\tproxy = ${proxy}\n` : ''}`,
    { mode: 0o600, flag: 'wx' },
  )
}

export function runCommand(command, args, { cwd = repositoryRoot, env = {}, label = command } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    })
    const stdout = []
    const stderr = []
    child.stdout.on('data', (chunk) => stdout.push(Buffer.from(chunk)))
    child.stderr.on('data', (chunk) => stderr.push(Buffer.from(chunk)))
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      const result = {
        code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      }
      if (code === 0) resolve(result)
      else reject(Object.assign(new Error(`${label} failed (${code === null ? signal : code})`), { result }))
    })
  })
}

async function waitUntil(label, operation, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      await sleep(100)
    }
  }
  throw new Error(`${label} deadline exceeded: ${lastError instanceof Error ? lastError.message : lastError}`)
}

export function createRpc(serverUrl) {
  return async function rpc(method, params = {}, { expectedCode, headers = {} } = {}) {
    const response = await fetch(`${serverUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(params),
  })
  const body = await response.json()
  if (expectedCode) {
    if (body?.code !== expectedCode) throw new Error(`${method} expected ${expectedCode}, got ${response.status} ${JSON.stringify(body)}`)
  } else if (!response.ok) {
    throw new Error(`${method} failed ${response.status}: ${body?.code ?? 'Unknown'} ${body?.message ?? ''}`)
  }
    return { status: response.status, body, requestId: response.headers.get('x-request-id') }
  }
}

function startCaptured(entry, { cwd, env, args = [], logPath, cgroupProcs }) {
  const command = cgroupProcs ? '/bin/bash' : process.execPath
  const commandArgs = cgroupProcs
    ? [
        '-c',
        'printf \"%s\" \"$$\" > \"$1\"; shift; exec \"$@\"',
        'beecodeai-cgroup-launch',
        cgroupProcs,
        process.execPath,
        entry,
        ...args,
      ]
    : [entry, ...args]
  const child = spawn(command, commandArgs, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    detached: true,
  })
  const chunks = []
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
  child.acceptanceLog = chunks
  child.acceptanceLogPath = logPath
  return child
}

async function flushLog(child) {
  if (child.acceptanceLogPath) await writeFile(child.acceptanceLogPath, Buffer.concat(child.acceptanceLog ?? []), { mode: 0o600 })
}

function viteEntry() {
  const requireFromWebapp = createRequire(join(webappRoot, 'package.json'))
  return join(dirname(requireFromWebapp.resolve('vite/package.json')), 'bin/vite.js')
}

async function buildProducts() {
  for (const directory of ['server', 'daemon', 'webapp']) {
    await rm(join(repositoryRoot, directory, 'dist'), { recursive: true, force: true })
    await runCommand('npm', ['--prefix', directory, 'run', 'build'], {
      env: buildProductEnvironment(directory),
      label: `${directory} build`,
    })
  }
}

export async function startEnvironment({ network, build = true } = {}) {
  if (!network) throw new Error('P2 acceptance network is required')
  const { serverUrl, daemonUrl, webappUrl, serverPort, daemonPort, webappPort } = network
  const rpc = createRpc(serverUrl)
  await Promise.all([serverPort, daemonPort, webappPort].map(portAvailable))
  if (build) await buildProducts()
  const root = await mkdtemp(join(tmpdir(), 'beecodeai-p2-acceptance-'))
  await chmod(root, 0o700)
  for (const name of ['attachments', 'daemon', 'home', 'logs', 'artifacts']) await mkdir(join(root, name), { mode: 0o700 })
  try {
    await prepareAcceptanceGitHubHome(join(root, 'home'))
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
  const cgroup = await createAcceptanceCgroup(root.split('/').at(-1).replace(/[^a-zA-Z0-9_-]/g, '-'))
  const children = []
  let browser
  let serverGeneration = 0
  let server
  const startServer = async () => {
    serverGeneration += 1
    const child = startCaptured(join(serverRoot, 'dist/index.js'), {
      cwd: serverRoot,
      env: {
        BEECODEAI_SERVER_ENV: 'acceptance',
        BEECODEAI_SERVER_HOST: '127.0.0.1',
        BEECODEAI_SERVER_PORT: String(serverPort),
        BEECODEAI_SERVER_PUBLIC_URL: serverUrl,
        BEECODEAI_SERVER_DB_PATH: join(root, 'server.db'),
        BEECODEAI_SERVER_ATTACHMENT_DIR: join(root, 'attachments'),
        BEECODEAI_SERVER_SCHEDULER_INTERVAL_MS: '100',
        BEECODEAI_SERVER_AUTO_FOLLOW_UP_MS: '400',
        BEECODEAI_SERVER_REPLY_REMINDER_MS: '400',
        BEECODEAI_SERVER_CLEANER_INTERVAL_MS: '1000',
        BEECODEAI_SERVER_TASK_TTL_MS: '500',
      },
      logPath: join(root, 'logs', `server-${serverGeneration}.log`),
    })
    children.push(child)
    await waitUntil('Server readiness', async () => {
      const { body } = await rpc('server/health')
      if (body.ready !== true) throw new Error('not ready')
    })
    return child
  }
  try {
    server = await startServer()
    const { body: computer } = await rpc('computer/create', { displayName: 'ST6 acceptance computer' })
    const daemonRuntime = buildDaemonRuntimeConfiguration(network, root, computer.computerId)
    await writeFile(join(root, 'daemon', 'daemon-config.json'), `${JSON.stringify(daemonRuntime.config)}\n`, { mode: 0o600, flag: 'wx' })
    let daemonGeneration = 0
    let daemon
    const startDaemon = () => {
      daemonGeneration += 1
      const child = startCaptured(join(daemonRoot, 'dist/index.js'), {
        cwd: daemonRoot,
        env: daemonRuntime.env,
        logPath: join(root, 'logs', `daemon-${daemonGeneration}.log`),
        cgroupProcs: cgroup.daemonProcs,
      })
      children.push(child)
      return child
    }
    daemon = startDaemon()
    await waitUntil('Daemon online', async () => {
      const { body } = await rpc('computer/status', { computerId: computer.computerId })
      if (body.ok !== true) throw new Error('offline')
    })
    const webapp = startCaptured(viteEntry(), {
      cwd: webappRoot,
      env: {},
      args: ['preview', '--host', '127.0.0.1', '--port', String(webappPort), '--strictPort'],
      logPath: join(root, 'logs', 'webapp.log'),
    })
    children.push(webapp)
    await waitUntil('Webapp readiness', async () => {
      const response = await fetch(webappUrl)
      if (!response.ok) throw new Error(String(response.status))
    })
    const requireFromWebapp = createRequire(join(webappRoot, 'package.json'))
    const { chromium } = requireFromWebapp('playwright')
    browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 430, height: 932 } })
    const page = await context.newPage()
    return {
      root,
      network,
      serverUrl,
      daemonUrl,
      daemonDbPath: daemonDatabasePath(root, daemonRuntime.env.BEECODEAI_ENV),
      webappUrl,
      serverPort,
      daemonPort,
      webappPort,
      rpc,
      encodeSessionContext: (context) => encodeSessionContext(network, context),
      cgroupRoot: cgroup.root,
      computerId: computer.computerId,
      children,
      get server() {
        return server
      },
      get daemon() {
        return daemon
      },
      webapp,
      browser,
      context,
      page,
      async cli(args, sessionContext = encodeSessionContext(network, { sessionId: 'p2-read', agentId: 'p2-read', taskId: 'p2-read' })) {
        const env = { BEECODEAI_DIR: join(root, 'daemon'), HOME: join(root, 'home') }
        const full = [join(daemonRoot, 'dist/cli/index.js'), '--json']
        if (sessionContext) full.push('--session-context', sessionContext)
        full.push(...args)
        const result = await runCommand(process.execPath, full, { cwd: daemonRoot, env, label: `beecodeai ${args.join(' ')}` })
        return JSON.parse(result.stdout)
      },
      async stopDaemon() {
        await stopChildProcessGroup(daemon)
        await flushLog(daemon)
      },
      async startDaemon() {
        daemon = startDaemon()
        await waitUntil('Daemon online after restart', async () => {
          const { body } = await rpc('computer/status', { computerId: computer.computerId })
          if (body.ok !== true) throw new Error('offline')
        })
        return daemon
      },
      async restartDaemon() {
        await this.stopDaemon()
        return this.startDaemon()
      },
      async stopServer() {
        await stopChildProcessGroup(server)
        await flushLog(server)
      },
      async startServer() {
        server = await startServer()
        await waitUntil('Daemon reconnect after Server restart', async () => {
          const { body } = await rpc('computer/status', { computerId: computer.computerId })
          if (body.ok !== true) throw new Error('offline')
        })
        return server
      },
      async restartServer() {
        await this.stopServer()
        return this.startServer()
      },
      async cleanup() {
        await browser?.close()
        for (const child of [...children].reverse()) {
          await stopChildProcessGroup(child)
          await flushLog(child)
        }
        await cgroup.cleanup()
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await browser?.close()
    for (const child of children.reverse()) {
      await stopChildProcessGroup(child).catch(() => undefined)
      await flushLog(child).catch(() => undefined)
    }
    await cgroup.cleanup().catch(() => undefined)
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

export async function setupWebapp(env) {
  const { page, webappUrl, serverUrl } = env
  await page.goto(webappUrl)
  const setup = page.getByRole('heading', { name: '连接 BeeCodeAI Server' })
  if (await setup.isVisible().catch(() => false)) {
    await page.getByLabel('Server 地址').fill(serverUrl)
    await page.getByRole('button', { name: '连接' }).click()
  }
  await page.getByRole('heading', { name: '电脑' }).waitFor()
}

export function encodeSessionContext({ serverUrl, daemonUrl }, { sessionId, agentId, taskId }) {
  return Buffer.from(JSON.stringify({ serverUrl, daemonUrl, sessionId, agentId, taskId })).toString('base64url')
}
