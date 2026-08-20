import { type ChildProcess, execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { isCanonicalBuildId } from '../../build-id-format'
import type { RequestFact } from '../../request-fact'
import {
  killManagedProcess,
  reserveLoopbackPort,
  startManagedProcess,
  stopManagedProcess,
} from './process'
import { waitForServerReady } from './readiness'

const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const execFileAsync = promisify(execFile)

export function resolveProductionDaemonExecutable(root: string, installed?: string): string {
  return installed ?? join(root, 'daemon/dist/production/beecodeai-linux-x64')
}

export function resolveProductionDaemonLaunch(
  root: string,
  installed?: string,
): { command: string; args: string[] } {
  return { command: resolveProductionDaemonExecutable(root, installed), args: ['daemon', 'run'] }
}

export function resolveProductionServerLaunch(root: string): { command: string; args: string[] } {
  return { command: 'node', args: [join(root, 'server/dist/index.js')] }
}

export function buildAcceptanceLoginProfile(path: string): string {
  return `export PATH="$PATH":'${path.replaceAll("'", `'"'"'`)}'\n`
}

export interface Isolation {
  root: string
  serverDatabaseName: string
  serverDatabaseUrl: string
  daemonRoot: string
}
interface ProcessHandle {
  pid?: number
  scheduledTask?: string
  taskRootPid?: number
  taskProcessIds?: number[]
}
interface RoundDependencies {
  createIsolation: (round: number) => Promise<Isolation>
  startServer: (
    isolation: Isolation,
    serverPort: number,
    onRequestFact: (fact: RequestFact) => void,
  ) => ProcessHandle
  waitServer: (serverUrl: string) => Promise<unknown>
  createComputer: (serverUrl: string, round: number) => Promise<number>
  writeDaemonConfig: (isolation: Isolation, serverUrl: string, computerId: number) => Promise<void>
  startDaemon: (isolation: Isolation, onRequestFact: (fact: RequestFact) => void) => ProcessHandle
  waitDaemon: (computerId: number) => Promise<void>
  waitRegistered: (serverUrl: string, computerId: number) => Promise<void>
  stopProcess: (process: ProcessHandle) => Promise<void>
  killProcess: (process: ProcessHandle) => Promise<void>
  removeIsolation: (isolation: Isolation) => Promise<void>
  reserveServerPort: () => Promise<number>
}

function childEnvironment(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra }
  delete env.ACCEPTANCE_ANTHROPIC_API_KEY
  delete env.ACCEPTANCE_OPENAI_API_KEY
  delete env.ACCEPTANCE_OPENAI_RESPONSE_API_KEY
  return env
}

async function createIsolation(round: number): Promise<Isolation> {
  const root = await mkdtemp(join(tmpdir(), `beecodeai-production-round-${round}-`))
  const databaseId = randomUUID().replaceAll('-', '').slice(0, 12)
  const serverDatabaseName = `beecodeai_test_r${databaseId}`
  let provisioningAttempted = false
  try {
    await chmod(root, 0o700)
    const daemonRoot = join(root, 'daemon')
    await mkdir(daemonRoot, { mode: 0o700 })
    const home = join(root, 'home')
    await mkdir(home, { mode: 0o700 })
    if (!process.env.PATH) throw new Error('Acceptance host PATH is missing')
    await writeFile(join(home, '.profile'), buildAcceptanceLoginProfile(process.env.PATH), {
      mode: 0o600,
      flag: 'wx',
    })
    const appUrl = process.env.PG17_APP_DATABASE_URL
    if (!appUrl) throw new Error('PG17_APP_DATABASE_URL is required for production acceptance')
    const serverDatabaseUrl = new URL(appUrl)
    serverDatabaseUrl.pathname = `/${serverDatabaseName}`
    provisioningAttempted = true
    await execFileAsync('npm', ['run', 'db:provision', '--', 'create', 'run', databaseId], {
      cwd: join(repositoryRoot, 'server'),
      env: process.env,
    })
    return { root, serverDatabaseName, serverDatabaseUrl: serverDatabaseUrl.toString(), daemonRoot }
  } catch (error) {
    const cleanupErrors: unknown[] = []
    if (provisioningAttempted)
      try {
        await execFileAsync('npm', ['run', 'db:provision', '--', 'drop', 'run', databaseId], {
          cwd: join(repositoryRoot, 'server'),
          env: process.env,
        })
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    try {
      await rm(root, { recursive: true, force: true })
    } catch (cleanupError) {
      cleanupErrors.push(cleanupError)
    }
    if (cleanupErrors.length > 0)
      throw new AggregateError(
        [error, ...cleanupErrors],
        'Production isolation setup cleanup failed',
      )
    throw error
  }
}

function startServer(
  isolation: Isolation,
  serverPort: number,
  onRequestFact: (fact: RequestFact) => void,
): ChildProcess {
  const serverUrl = `http://127.0.0.1:${serverPort}`
  const launch = resolveProductionServerLaunch(repositoryRoot)
  return startManagedProcess(launch.command, launch.args, {
    cwd: join(repositoryRoot, 'server'),
    env: childEnvironment({
      BEECODEAI_SERVER_ENV: 'acceptance',
      BEECODEAI_SERVER_HOST: '127.0.0.1',
      BEECODEAI_SERVER_PORT: String(serverPort),
      BEECODEAI_SERVER_PUBLIC_URL: serverUrl,
      BEECODEAI_SERVER_DATABASE_URL: isolation.serverDatabaseUrl,
      BEECODEAI_SERVER_DATABASE_POOL_MAX: '2',
      BEECODEAI_SERVER_ATTACHMENT_DIR: join(isolation.root, 'attachments'),
    }),
    onRequestFact,
  })
}

export async function serverRpc(
  serverUrl: string,
  method: string,
  params: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${serverUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  const body = (await response.json()) as Record<string, unknown>
  if (!response.ok) {
    const code = body.code
    const message = body.message
    const canonical =
      typeof code === 'string' &&
      /^[A-Za-z][A-Za-z0-9]*$/.test(code) &&
      code.length <= 64 &&
      typeof message === 'string' &&
      message.length > 0 &&
      message.length <= 256 &&
      [...message].every((character) => {
        const codePoint = character.codePointAt(0) ?? 0
        return codePoint >= 32 && codePoint !== 127
      })
    throw new Error(
      canonical
        ? `${method} failed with ${response.status}: ${code}: ${message}`
        : `${method} failed with ${response.status}`,
    )
  }
  return body
}

async function createComputer(serverUrl: string, round: number): Promise<number> {
  const body = await serverRpc(serverUrl, 'computer/create', {
    name: `Production acceptance round ${round}`,
  })
  if (
    typeof body.computerId !== 'number' ||
    !Number.isSafeInteger(body.computerId) ||
    body.computerId <= 0
  ) {
    throw new Error('computer/create returned an invalid computerId')
  }
  return body.computerId
}

async function writeDaemonConfig(
  isolation: Isolation,
  serverUrl: string,
  computerId: number,
): Promise<void> {
  if (process.platform === 'win32' && process.env.BEECODEAI_ACCEPTANCE_WINDOWS_TASK === '1') {
    const executable = process.env.BEECODEAI_ACCEPTANCE_DAEMON_EXECUTABLE
    if (!executable) throw new Error('Windows acceptance daemon executable is missing')
    await execFileAsync(
      executable,
      ['daemon', 'install', '--server-url', serverUrl, '--computer-id', String(computerId)],
      { cwd: isolation.root, env: childEnvironment({ BEECODEAI_ENV: 'v6' }) },
    )
    return
  }
  await writeFile(
    join(isolation.daemonRoot, 'daemon-config.json'),
    `${JSON.stringify({ computerId, serverUrl })}\n`,
    { mode: 0o600, flag: 'wx' },
  )
}

function startDaemon(
  isolation: Isolation,
  onRequestFact: (fact: RequestFact) => void,
): ChildProcess {
  if (process.platform === 'win32' && process.env.BEECODEAI_ACCEPTANCE_WINDOWS_TASK === '1') {
    const taskName = 'BeeCodeAI Daemon v6'
    const child = startManagedProcess(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Start-ScheduledTask -TaskName '${taskName}' -ErrorAction Stop`,
      ],
      {
        cwd: isolation.root,
        env: childEnvironment({ BEECODEAI_ENV: 'v6' }),
        onRequestFact,
      },
    )
    ;(child as ChildProcess & { scheduledTask?: string }).scheduledTask = taskName
    return child
  }
  const launch = resolveProductionDaemonLaunch(
    repositoryRoot,
    process.env.BEECODEAI_ACCEPTANCE_DAEMON_EXECUTABLE,
  )
  return startManagedProcess(launch.command, launch.args, {
    cwd: isolation.root,
    env: childEnvironment({
      BEECODEAI_ENV: 'v6',
      BEECODEAI_DIR: isolation.daemonRoot,
      HOME: join(isolation.root, 'home'),
      HOST: '127.0.0.1',
    }),
    onRequestFact,
  })
}

async function findInstalledTaskProcessIds(): Promise<number[]> {
  const root = process.env.LOCALAPPDATA
  if (!root) throw new Error('LOCALAPPDATA is required for Windows acceptance')
  const executable = join(root, 'BeeCodeAI', 'beecodeai-desktop.exe').replaceAll("'", "''")
  const script = `$path = [IO.Path]::GetFullPath('${executable}')
$all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
$roots = @($all | Where-Object { $_.ExecutablePath -and [IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $path -and [string]$_.CommandLine -match '--daemon-host' })
$found = @{}
$queue = [Collections.Generic.Queue[int]]::new()
foreach ($rootProcess in $roots) { $queue.Enqueue([int]$rootProcess.ProcessId) }
while ($queue.Count -gt 0) { $currentPid = $queue.Dequeue(); if ($found.ContainsKey($currentPid)) { continue }; $found[$currentPid] = $true; foreach ($child in $all | Where-Object { [int]$_.ParentProcessId -eq $currentPid }) { $queue.Enqueue([int]$child.ProcessId) } }
@($all | Where-Object { $found.ContainsKey([int]$_.ProcessId) } | ForEach-Object { $_.ProcessId })`
  const output = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    script,
  ])
  return output.stdout
    .split(/\r?\n/u)
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
}

async function findInstalledTaskRootPid(): Promise<number | undefined> {
  const ids = await findInstalledTaskProcessIds()
  return ids[0]
}

async function findAliveProcessIds(processIds: number[]): Promise<number[]> {
  if (processIds.length === 0) return []
  const script = `$ids = @(${processIds.join(',')})
@(Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object { $_.Id })`
  const output = await execFileAsync('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-Command',
    script,
  ])
  return output.stdout
    .split(/\r?\n/u)
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
}

async function waitInstalledTaskTreeEmpty(frozenIds: number[] = []): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const currentIds = await findInstalledTaskProcessIds()
    const aliveFrozenIds = await findAliveProcessIds(frozenIds)
    if (aliveFrozenIds.length === 0 && currentIds.length === 0) return
    await sleep(250)
  }
  throw new Error('Installed Scheduled Task native host did not exit within 30 seconds')
}

async function waitForValue<T>(
  read: () => Promise<T | undefined>,
  description: string,
  deadlineMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + deadlineMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await sleep(500)
  }
  throw new Error(`${description} did not become ready within 30 seconds`)
}

async function waitForRpc(
  operation: () => Promise<boolean>,
  description: string,
  deadlineMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + deadlineMs
  let lastError = new Error(`${description} not ready`)
  do {
    try {
      if (await operation()) return
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
    await sleep(100)
  } while (Date.now() < deadline)
  throw new Error(`${description} deadline exceeded: ${lastError.message}`)
}

export function isCanonicalDaemonHealth(value: unknown, computerId: number): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const health = value as Record<string, unknown>
  const keys = Object.keys(health).sort().join(',')
  if (keys !== 'computerId,ok' && keys !== 'buildId,computerId,ok') return false
  if (health.ok !== true || health.computerId !== computerId) return false
  return (
    health.buildId === undefined ||
    (typeof health.buildId === 'string' && isCanonicalBuildId(health.buildId))
  )
}

async function waitDaemon(computerId: number): Promise<void> {
  await waitForRpc(async () => {
    const response = await fetch('http://127.0.0.1:9690/api/daemon/computer/health', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerId }),
    })
    if (!response.ok) return false
    return isCanonicalDaemonHealth(await response.json(), computerId)
  }, 'Daemon health')
}

async function waitRegistered(serverUrl: string, computerId: number): Promise<void> {
  await waitForRpc(async () => {
    const body = await serverRpc(serverUrl, 'computer/status', { computerId })
    return body.ok === true && body.computerId === computerId
  }, 'Server registered Computer')
}

async function removeIsolation(isolation: Isolation): Promise<void> {
  const databaseId = isolation.serverDatabaseName.slice('beecodeai_test_r'.length)
  await execFileAsync('npm', ['run', 'db:provision', '--', 'drop', 'run', databaseId], {
    cwd: join(repositoryRoot, 'server'),
    env: process.env,
  })
  await rm(isolation.root, { recursive: true, force: true })
  try {
    await access(isolation.root)
    throw new Error(`Acceptance isolation still exists: ${isolation.root}`)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Acceptance isolation')) throw error
  }
}

const defaults: RoundDependencies = {
  createIsolation,
  startServer,
  waitServer: (serverUrl) => waitForServerReady(serverUrl),
  createComputer,
  writeDaemonConfig,
  startDaemon,
  waitDaemon,
  waitRegistered,
  stopProcess: async (child) => {
    const task = (child as ChildProcess & { scheduledTask?: string }).scheduledTask
    if (task && process.platform === 'win32') {
      const processIds = await findInstalledTaskProcessIds()
      await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Stop-ScheduledTask -TaskName '${task}' -ErrorAction SilentlyContinue`,
      ])
      await waitInstalledTaskTreeEmpty(processIds)
      return
    }
    await stopManagedProcess(child as ChildProcess, 10_000)
  },
  killProcess: async (child) => {
    const task = (child as ChildProcess & { scheduledTask?: string }).scheduledTask
    if (task && process.platform === 'win32') {
      const processIds = await findInstalledTaskProcessIds()
      const taskPid = processIds[0]
      if (taskPid === undefined)
        throw new Error('Installed Scheduled Task native host PID is unavailable')
      await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Stop-Process -Id ${taskPid} -Force -ErrorAction Stop`,
      ])
      await waitInstalledTaskTreeEmpty(processIds)
      return
    }
    await killManagedProcess(child as ChildProcess, 10_000)
  },
  removeIsolation,
  reserveServerPort: reserveLoopbackPort,
}

export interface ProductionRoundEvidence {
  round: number
  computerId: number
  serverDatabaseName: string
  daemonRoot: string
  cleanupConfirmed: boolean
  cleanupIssues: string[]
}

export class ProductionRoundFailure extends Error {
  readonly evidence: ProductionRoundEvidence

  constructor(message: string, evidence: ProductionRoundEvidence, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ProductionRoundFailure'
    this.evidence = evidence
  }
}

export async function runProductionRound<T>(
  round: number,
  operation: (context: {
    serverUrl: string
    computerId: number
    isolation: Isolation
    requestFacts: RequestFact[]
    restartDaemon: () => Promise<{ previousPid: number; currentPid: number }>
  }) => Promise<T>,
  overrides: Partial<RoundDependencies> = {},
): Promise<ProductionRoundEvidence & { cleanupConfirmed: true; operation: T }> {
  const dependencies = { ...defaults, ...overrides }
  const isolation = await dependencies.createIsolation(round)
  let server: ProcessHandle | null = null
  let daemon: ProcessHandle | null = null
  let computerId = 0
  let operationResult!: T
  let primaryError: unknown
  const requestFacts: RequestFact[] = []
  const collectRequestFact = (fact: RequestFact) => requestFacts.push(fact)
  try {
    const serverPort = await dependencies.reserveServerPort()
    const serverUrl = `http://127.0.0.1:${serverPort}`
    server = dependencies.startServer(isolation, serverPort, collectRequestFact)
    await dependencies.waitServer(serverUrl)
    computerId = await dependencies.createComputer(serverUrl, round)
    await dependencies.writeDaemonConfig(isolation, serverUrl, computerId)
    daemon = dependencies.startDaemon(isolation, collectRequestFact)
    await dependencies.waitDaemon(computerId)
    await dependencies.waitRegistered(serverUrl, computerId)
    const restartDaemon = async () => {
      if (!daemon?.pid) throw new Error('Running Daemon PID is unavailable')
      const scheduledTask = (daemon as ProcessHandle & { scheduledTask?: string }).scheduledTask
      const previousPid = scheduledTask
        ? await findInstalledTaskRootPid().then((pid) => {
            if (pid === undefined) throw new Error('Scheduled Task native host PID is unavailable')
            return pid
          })
        : daemon.pid
      if (previousPid === undefined) throw new Error('Running Daemon PID is unavailable')
      await dependencies.killProcess(daemon)
      daemon = null
      const replacement = scheduledTask
        ? ({ scheduledTask } as ProcessHandle)
        : dependencies.startDaemon(isolation, collectRequestFact)
      daemon = replacement
      const currentPid = scheduledTask
        ? await waitForValue(
            async () => {
              const pid = await findInstalledTaskRootPid()
              return pid !== undefined && pid !== previousPid ? pid : undefined
            },
            'Scheduled Task native host restart',
            90_000,
          )
        : replacement.pid
      if (!currentPid) throw new Error('Restarted Daemon PID is unavailable')
      await dependencies.waitDaemon(computerId)
      await dependencies.waitRegistered(serverUrl, computerId)
      return { previousPid, currentPid }
    }
    operationResult = await operation({
      serverUrl,
      computerId,
      isolation,
      requestFacts,
      restartDaemon,
    })
  } catch (error) {
    primaryError = error
  }

  const cleanupIssues: string[] = []
  if (daemon) {
    try {
      await dependencies.stopProcess(daemon)
    } catch {
      cleanupIssues.push('Daemon cleanup failed')
    }
  }
  if (server) {
    try {
      await dependencies.stopProcess(server)
    } catch {
      cleanupIssues.push('Server cleanup failed')
    }
  }
  try {
    await dependencies.removeIsolation(isolation)
  } catch {
    cleanupIssues.push('Isolation cleanup failed')
  }
  const evidence: ProductionRoundEvidence = {
    round,
    computerId,
    serverDatabaseName: isolation.serverDatabaseName,
    daemonRoot: isolation.daemonRoot,
    cleanupConfirmed: cleanupIssues.length === 0,
    cleanupIssues,
  }
  if (primaryError !== undefined) {
    throw new ProductionRoundFailure(
      primaryError instanceof Error ? primaryError.message : String(primaryError),
      evidence,
      { cause: primaryError },
    )
  }
  if (cleanupIssues.length > 0) {
    throw new ProductionRoundFailure('Production round cleanup failed', evidence)
  }
  return { ...evidence, cleanupConfirmed: true, operation: operationResult }
}

export function runReadinessRound(round: number, overrides: Partial<RoundDependencies> = {}) {
  return runProductionRound(round, async () => undefined, overrides)
}
