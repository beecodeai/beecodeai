import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CommittedChangePublisher } from '../../src/committed-changes.js'
import { ComputerReachabilityService } from '../../src/computer-reachability.js'
import { computerTokenHash } from '../../src/computer-token.js'
import {
  DAEMON_TUNNEL_PATH,
  type DaemonTunnelOptions,
  DaemonTunnelRegistry,
} from '../../src/daemon-tunnel.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { GlobalEventPublisher } from '../../src/global-events.js'
import { createSecretBox } from '../../src/secret-box.js'
import { TaskEventPublisher } from '../../src/task-event-publisher.js'
import { attachUpgradeDispatcher } from '../../src/ws-upgrade.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { SEAM_BINARY_PAYLOAD, SEAM_LARGE_PATH, SEAM_SESSION_ID } from '../fixtures/seam-payload.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const daemonRoot = join(repoRoot, 'daemon')

/** daemon 侧 seam 夹具的规范路径；server 只以子进程路径消费，不 import。 */
export function daemonSeamFixture(name: string): string {
  return join(daemonRoot, 'tests', 'fixtures', 'daemon-seam', name)
}

const defaultFixturePath = daemonSeamFixture('daemon-main.ts')

export function seamToken(computerId: number): string {
  return `${computerId}.${'A'.repeat(43)}`
}

/** 逐请求的 daemon access log（stdout/stderr 各一条），断言不依赖，禁止进入 daemonLines。 */
export function isAccessLogLine(line: string): boolean {
  return /^\[(INFO|WARN|ERROR)\] rid=\S+ http=(in|out)\b/.test(line)
}

export function resolveBunBin(): string {
  const override = process.env.BEECODEAI_TEST_BUN
  if (override) return override
  try {
    const install = execFileSync('mise', ['where', 'bun'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const candidate = join(install, 'bin', 'bun')
    if (existsSync(candidate)) return candidate
  } catch {
    /* mise is optional */
  }
  return 'bun'
}

export interface DaemonSeamHarness {
  readonly target: OpenTestDatabase
  readonly db: ServerDatabase
  readonly registry: DaemonTunnelRegistry
  readonly computerId: number
  readonly instanceId: string
  readonly token: string
  readonly wsUrl: string
  /** Server 基础地址（http）；PR2 真实客户端据此派生隧道地址。 */
  readonly serverUrl: string
  readonly daemonLines: string[]
  readonly daemonPid: number | undefined
  /** 可达性变更事件（含发布瞬间的隧道可达态），供接缝测试断言 online/offline 发布。 */
  readonly reachabilityEvents: {
    type: 'computer.updated'
    computerId: number
    tunnelReachable: boolean
  }[]
  waitForReachable(timeoutMs?: number): Promise<void>
  waitForDaemonLine(prefix: string, timeoutMs?: number): Promise<string>
  /** 等待当前 fixture daemon 进程退出（例如注册被拒后 fixture 自行退出）。 */
  waitForDaemonExit(timeoutMs?: number): Promise<void>
  /** 用新的 instanceId 重启 fixture daemon，模拟 Daemon 实例切换。 */
  restartDaemon(instanceId: string): Promise<void>
  /** 额外启动一个同 computerId、不同 instanceId 的 daemon 子进程（并发注册用例）。 */
  startConcurrentDaemon(instanceId: string): void
  stop(): Promise<void>
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('ServerAddressUnavailable')
  return address.port
}

export async function startDaemonSeamHarness(
  options: {
    computerId?: number
    instanceId?: string
    registryOptions?: DaemonTunnelOptions
    seedDeleted?: boolean
    /** false 时只起 Server 侧 registry+分发器，用于纯鉴权/close code 测试。 */
    spawnDaemon?: boolean
    /** 覆盖被拉起的 Daemon fixture 文件；默认 PR1 的 daemon-main.ts。 */
    fixtureFile?: string
    /** 追加到 fixture 子进程的环境变量。 */
    extraEnv?: Record<string, string>
    /** 注册前 DB 里的旧 instanceId（用于验证 probe 失败回退）。 */
    initialInstanceId?: string
    /** 注册前 DB 里的旧 lastReportSeq（用于验证回退恢复该值）。 */
    initialLastReportSeq?: number
    /** 注入隧道依赖：实例变更后的 desired-ended stop / active 恢复触发。 */
    enqueueComputer?: (computerId: number) => void
    recoverComputer?: (computerId: number) => void
  } = {},
): Promise<DaemonSeamHarness> {
  const computerId = options.computerId ?? 4242
  const instanceId = options.instanceId ?? 'inst-seam-1'
  const token = seamToken(computerId)
  const target = await openTestDatabase('daemon_tunnel')
  const db = target.database
  await target.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","instanceId","lastReportSeq","createdAt","updatedAt") VALUES ($1,1,$2,$3,$4,$5,1,1)',
    [
      computerId,
      'Seam Computer',
      computerTokenHash(token),
      options.initialInstanceId ?? null,
      options.initialLastReportSeq ?? 0,
    ],
  )
  if (options.seedDeleted)
    await target.query('UPDATE "computers" SET "deletedAt" = 2 WHERE "id" = $1', [computerId])
  await target.syncIdentities()
  const secretBox = createSecretBox()
  // 直插的是明文 token；转成密文（等同 Server 启动迁移），否则隧道 authenticate 会 fail loud。
  await encryptSeededSecrets(db.orm)
  const globalEvents = new GlobalEventPublisher()
  const committedChanges = new CommittedChangePublisher(globalEvents, new TaskEventPublisher())
  const reachabilityEvents: {
    type: 'computer.updated'
    computerId: number
    tunnelReachable: boolean
  }[] = []
  let tunnelReachable: (computerId: number) => boolean = () => false
  const computerReachability = new ComputerReachabilityService(db.orm, {
    publish: (event) => {
      reachabilityEvents.push({ ...event, tunnelReachable: tunnelReachable(event.computerId) })
    },
    isTunnelReachable: (computerId) => tunnelReachable(computerId),
  })
  const registry = new DaemonTunnelRegistry(
    {
      db,
      secretBox,
      committedChanges,
      computerReachability,
      ...(options.enqueueComputer === undefined
        ? {}
        : { enqueueComputer: options.enqueueComputer }),
      ...(options.recoverComputer === undefined
        ? {}
        : { recoverComputer: options.recoverComputer }),
    },
    options.registryOptions ?? {},
  )
  tunnelReachable = (computerId) => registry.isReachable(computerId)
  const server = createServer()
  attachUpgradeDispatcher(server, {
    [DAEMON_TUNNEL_PATH]: (req, socket, head) => registry.handleUpgrade(req, socket, head),
  })
  const port = await listen(server)
  const wsUrl = `ws://127.0.0.1:${port}${DAEMON_TUNNEL_PATH}`
  const serverUrl = `http://127.0.0.1:${port}`
  const daemonLines: string[] = []
  const attachLogs = (proc: ChildProcess): void => {
    proc.stdout?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        // 逐请求的 access log 与测试无关，且 4h 长跑下会无界累积（见 #43537）。
        if (isAccessLogLine(line)) continue
        daemonLines.push(line)
      }
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue
        // 必须在加 STDERR 前缀前判定，否则 WARN/ERROR access log 判断不中（见 #43537）。
        if (isAccessLogLine(line)) continue
        daemonLines.push(`STDERR ${line}`)
      }
    })
  }
  const spawnDaemon = (nextInstanceId: string): ChildProcess =>
    spawn(resolveBunBin(), [options.fixtureFile ?? defaultFixturePath], {
      cwd: repoRoot,
      env: {
        ...process.env,
        SEAM_SERVER_WS_URL: wsUrl,
        SEAM_SERVER_URL: serverUrl,
        SEAM_COMPUTER_ID: String(computerId),
        SEAM_INSTANCE_ID: nextInstanceId,
        SEAM_COMPUTER_TOKEN: token,
        SEAM_SESSION_ID: String(SEAM_SESSION_ID),
        SEAM_BINARY_PAYLOAD,
        SEAM_LARGE_PATH,
        ...options.extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  const children: ChildProcess[] = []
  const startDaemon = (nextInstanceId: string): ChildProcess => {
    const proc = spawnDaemon(nextInstanceId)
    attachLogs(proc)
    children.push(proc)
    return proc
  }
  let child: ChildProcess | undefined =
    options.spawnDaemon === false ? undefined : startDaemon(instanceId)

  const waitForDaemonLine = async (prefix: string, timeoutMs = 15000): Promise<string> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = daemonLines.find((line) => line.startsWith(prefix))
      if (found) return found
      if (child?.exitCode !== null && child !== undefined)
        throw new Error(`daemon seam exited early: ${daemonLines.join(' | ')}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`timeout waiting for ${prefix}; saw: ${daemonLines.join(' | ')}`)
  }

  const waitForDaemonExit = async (timeoutMs = 15000): Promise<void> => {
    const target = child
    if (!target || target.exitCode !== null) return
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const onExit = (): void => {
        clearTimeout(timer)
        resolve()
      }
      timer = setTimeout(() => {
        target.removeListener('exit', onExit)
        reject(new Error(`timeout waiting for daemon exit; daemon: ${daemonLines.join(' | ')}`))
      }, timeoutMs)
      target.once('exit', onExit)
    })
  }

  const waitForReachable = async (timeoutMs = 15000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (registry.isReachable(computerId)) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error(`timeout waiting for tunnel ready; daemon: ${daemonLines.join(' | ')}`)
  }

  const stopChild = async (): Promise<void> => {
    const target = child
    if (!target || target.exitCode !== null) return
    target.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      if (target.exitCode !== null) return resolve()
      const fallback = setTimeout(() => {
        if (target.exitCode === null) target.kill('SIGKILL')
        resolve()
      }, 2000)
      target.once('exit', () => {
        clearTimeout(fallback)
        resolve()
      })
    })
  }

  /** 用新的 instanceId 重启 fixture daemon，模拟 Daemon 实例切换。 */
  const restartDaemon = async (nextInstanceId: string): Promise<void> => {
    await stopChild()
    const deadline = Date.now() + 10_000
    while (registry.isReachable(computerId) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10))
    child = startDaemon(nextInstanceId)
  }

  return {
    target,
    db,
    registry,
    computerId,
    instanceId,
    token,
    wsUrl,
    serverUrl,
    daemonLines,
    daemonPid: child?.pid,
    reachabilityEvents,
    waitForReachable,
    waitForDaemonLine,
    waitForDaemonExit,
    restartDaemon,
    startConcurrentDaemon: (nextInstanceId: string) => {
      startDaemon(nextInstanceId)
    },
    async stop() {
      await registry.close().catch(() => {})
      await new Promise<void>((r) => server.close(() => r()))
      for (const proc of children) if (proc.exitCode === null) proc.kill('SIGTERM')
      await Promise.all(
        children.map(
          (proc) =>
            new Promise<void>((resolve) => {
              if (proc.exitCode !== null) return resolve()
              proc.once('exit', () => resolve())
              setTimeout(() => {
                if (proc.exitCode === null) proc.kill('SIGKILL')
                resolve()
              }, 2000)
            }),
        ),
      )
      await target.cleanup()
    },
  }
}
