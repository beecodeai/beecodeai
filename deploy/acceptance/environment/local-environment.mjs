import { randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  buildProducts,
  daemonRoot,
  repositoryRoot,
  serverRoot,
  startProduct,
  webappRoot,
} from './commands.mjs'
import {
  enrollComputerForAcceptance,
  prepareComputerIdentity,
} from './computer-identity.mjs'
import {
  acceptanceDatabaseUrl,
  buildDatabaseName,
  provisionAcceptanceDatabase,
} from './database.mjs'
import { cleanupEnvironment } from './environment-cleanup.mjs'
import { createEnvironmentLayout } from './layout.mjs'
import { seedAcceptanceEnvironment } from './manual-seed.mjs'
import { writeEnvironmentManifest } from './manifest.mjs'
import {
  assertPortAvailable,
  parseEnvironmentArguments,
  resolveAcceptanceNetwork,
} from './network.mjs'
import { createDaemonSupervisor } from './process-supervisor.mjs'
import {
  buildDaemonRuntimeConfiguration,
  buildMarker,
  buildServerRuntimeConfiguration,
  daemonConfigPath,
} from './product-config.mjs'
import {
  postRpc,
  waitForComputer,
  waitForDaemon,
  waitForServer,
  waitForWebapp,
  waitForWebSocketReady,
} from './readiness.mjs'
import { runCliRoutingCheck } from '../verifier/cli-routing-check.mjs'

/** 失败路径的 cleanup：cleanup 抛错只记日志，不能覆盖原始失败原因。 */
export async function cleanupPreservingError(cleanup, error) {
  try {
    await cleanup()
  } catch (cleanupError) {
    console.error('[acceptance] cleanup failed while handling an error:', cleanupError)
  }
  throw error
}
/** 本地验收登录链接：hash 携带仅验收使用的自动填充参数。 */
export function buildAcceptanceLoginUrl(webappUrl, { account, password }) {
  const params = new URLSearchParams({
    acceptance_account: account,
    acceptance_password: password,
  })
  return `${webappUrl}/#/login?${params.toString()}`
}

/**
 * 交互验收环境才输出登录链接；`--defer-computer` 是 e2e 机器流程，
 * stdout 会被 run-real-environment-e2e.mjs 写进 environment.log，返回 null 避免口令落盘。
 */
export function acceptanceLoginLine({ deferComputer }, webappUrl, credentials) {
  if (deferComputer) return null
  return `Login:   ${buildAcceptanceLoginUrl(webappUrl, credentials)}`
}

function createEnvironmentId() {
  return `run-${Date.now()}-${process.pid}-${randomInt(1000, 10_000)}`
}

const CHILD_LOG_TAIL_CHARS = 2000

function readLogTail(logPath) {
  try {
    return readFileSync(logPath, 'utf8').trimEnd().slice(-CHILD_LOG_TAIL_CHARS)
  } catch {
    return ''
  }
}

function childFailure(name, child, isStopping, logPath) {
  return new Promise((_, reject) => {
    child.once('exit', (code, signal) => {
      if (!isStopping()) {
        const reason = `${name} exited unexpectedly (${code === null ? signal : code})`
        // 失败后环境现场会被清理，把子进程日志尾部带进错误里，否则夜间只看到一句退出码。
        const tail = logPath ? readLogTail(logPath) : ''
        reject(new Error(tail ? `${reason}\n${tail}` : reason))
      }
    })
  })
}

export async function startLocalAcceptanceEnvironment(
  options,
  // full profile 有 3 个需要重启 Daemon 的用例（daemon-crash-and-resume、
  // daemon-crash-continuation、daemon-graceful-continuation），预算取 4 留一次余量。
  { build = true, onWebSetupReady, maxDaemonRestarts = 4 } = {},
) {
  let stopping = false
  let cleanupPromise
  let network
  let layout
  let databaseName
  let server
  let webapp
  let daemonSupervisor
  let manifestPath

  // overrides.keepData 供「run 失败/超时时保留现场」用（见 cli/commands.mjs）：失败时强制保留
  // environment 目录与数据库，使 daemon session store（含 -wal）在 run 结束后仍可诊断。
  const cleanup = (overrides = {}) => {
    if (!cleanupPromise) {
      stopping = true
      const keepData = overrides.keepData ?? options.keepData
      cleanupPromise = cleanupEnvironment({
        server,
        webapp,
        daemonSupervisor,
        repositoryTmpRoot: layout?.runtimeTestRoot,
        environmentRoot: layout?.environmentRoot,
        reportRoot: layout?.reportRoot,
        keepData,
        ports: network ? [network.serverPort, network.daemonPort, network.webappPort] : [],
        portHosts: network
          ? [network.serverBindHost, network.daemonBindHost, network.publicHost]
          : [],
        cleanupDatabase:
          databaseName && !keepData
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
      [
        [network.serverPort, network.serverBindHost],
        [network.daemonPort, network.daemonBindHost],
        [network.webappPort, network.publicHost],
      ].map(([port, host]) => assertPortAvailable(port, host)),
    )
    const environmentId = createEnvironmentId()
    layout = await createEnvironmentLayout({ repositoryRoot, environmentId })
    manifestPath = join(layout.reportRoot, 'environment.json')
    databaseName = buildDatabaseName(environmentId)
    await provisionAcceptanceDatabase('create', databaseName)

    const serverRuntime = buildServerRuntimeConfiguration(
      network,
      layout,
      acceptanceDatabaseUrl(databaseName),
    )
    server = startProduct(['run', 'start:production'], {
      command: 'bun',
      cwd: serverRoot,
      env: serverRuntime.env,
      logPath: join(layout.reportRoot, 'server.log'),
    })
    const serverFailure = childFailure(
      'Server',
      server,
      () => stopping,
      join(layout.reportRoot, 'server.log'),
    )
    await waitForServer(network)

    webapp = startProduct(['run', 'preview', '--', ...serverRuntime.viteArgs.slice(1)], {
      cwd: webappRoot,
      env: serverRuntime.viteEnv,
      logPath: join(layout.reportRoot, 'webapp.log'),
    })
    const webappFailure = childFailure(
      'Webapp',
      webapp,
      () => stopping,
      join(layout.reportRoot, 'webapp.log'),
    )
    await waitForWebapp(network)
    await onWebSetupReady?.({ network, root: layout.environmentRoot, databaseName })

    let humanToken
    let humanCredentials
    const ensureHumanSession = async () => {
      if (!humanToken) {
        // 认领与登录身份统一为内置管理员：登录码只设密码。
        humanCredentials = {
          account: 'admin',
          password: process.env.BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD ?? 'acceptance-password',
        }
        const { account, password } = humanCredentials
        // 新 Server 先监听、再异步就绪：health 可能先返回 ready=false / initialized=null。
        // 等机器侧就绪再判断要不要认领，否则会把「正在初始化」当成「未认领」。
        let health = await postRpc(network.daemonServerUrl, 'server/health', {})
        for (let waited = 0; health.ready !== true && waited < 30_000; waited += 250) {
          await new Promise((resolve) => setTimeout(resolve, 250))
          health = await postRpc(network.daemonServerUrl, 'server/health', {})
        }
        if (health.ready !== true) throw new Error('Server did not become ready within 30s')
        if (!health.initialized) {
          await postRpc(network.daemonServerUrl, 'auth/bootstrap', {
            bootstrapCode: serverRuntime.env.BEECODEAI_SERVER_BOOTSTRAP_CODE,
            password,
          })
        }
        const session = await postRpc(network.daemonServerUrl, 'auth/login', { account, password })
        humanToken = session.token
      }
      return humanToken
    }
    const authenticatedRpc = async (method, params) => {
      await ensureHumanSession()
      return postRpc(network.daemonServerUrl, method, params, humanToken)
    }
    const computerId = await prepareComputerIdentity({
      deferComputer: options.deferComputer,
      input: process.stdin,
      createComputer: () =>
        authenticatedRpc('computer/create', { name: 'Local runtime test computer' }),
      getComputer: (id) => authenticatedRpc('computer/get', { id }),
    })
    const installConfig = await authenticatedRpc('computer/installConfig', { id: computerId })
    const computerConfig = await enrollComputerForAcceptance({ installConfig })
    await ensureHumanSession()
    await waitForWebSocketReady(network.webSocketUrl, network.webappUrl, { token: humanToken })
    const daemonRuntime = buildDaemonRuntimeConfiguration(network, layout, computerConfig)
    await writeFile(daemonConfigPath(layout), `${JSON.stringify(daemonRuntime.config)}\n`, {
      mode: 0o600,
      flag: 'wx',
    })

    const processIds = { server: server.pid, daemon: 0, webapp: webapp.pid }
    const persistManifest = () =>
      writeEnvironmentManifest(manifestPath, {
        schemaVersion: 1,
        environmentId,
        environmentRoot: layout.environmentRoot,
        reportRoot: layout.reportRoot,
        fixtureRepoRoot: layout.fixtureRepoRoot,
        serverUrl: network.serverUrl,
        daemonUrl: network.daemonUrl,
        webappUrl: network.webappUrl,
        computerId,
        databaseName,
        // 精确 stop 入口：停止本轮只认这个 PID，避免按进程名误杀其它任务的 env。
        runnerPid: process.pid,
        processIds: { ...processIds },
      })
    daemonSupervisor = createDaemonSupervisor({
      maxRestarts: maxDaemonRestarts,
      startProcess: () =>
        startProduct(daemonRuntime.entryArgs, {
          command: daemonRuntime.command,
          cwd: daemonRoot,
          env: daemonRuntime.env,
          logPath: join(layout.reportRoot, 'daemon.log'),
        }),
      stopProcess: async (child) => {
        const { stopOwnedProcess } = await import('./process-tree.mjs')
        await stopOwnedProcess(child)
      },
      onStart: (child) => {
        processIds.daemon = child.pid
        return persistManifest()
      },
    })
    daemonSupervisor.start()
    await daemonSupervisor.whenReady()
    await waitForDaemon(network)
    await waitForComputer(network, computerId, humanToken)

    const unexpectedExit = Promise.race([serverFailure, webappFailure, daemonSupervisor.failure])
    return {
      environmentId,
      network,
      databaseName,
      computerId,
      computerToken: computerConfig.computerToken,
      humanToken,
      humanCredentials,
      root: layout.environmentRoot,
      reportRoot: layout.reportRoot,
      fixtureRepoRoot: layout.fixtureRepoRoot,
      manifestPath,
      cleanup,
      unexpectedExit,
    }
  } catch (error) {
    await cleanupPreservingError(cleanup, error)
  }
}

export async function runLocalAcceptance(argv = process.argv.slice(2)) {
  const options = parseEnvironmentArguments(argv)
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
  const stop = (code) => {
    if (!environment && environmentPromise && options.deferComputer) {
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
  process.once('SIGINT', () => void stop(130))
  process.once('SIGTERM', () => void stop(143))
  try {
    environmentPromise = startLocalAcceptanceEnvironment(options, {
      onWebSetupReady: options.deferComputer
        ? ({ network, root, databaseName }) =>
            console.log(buildMarker('LOCAL_ACCEPTANCE_NETWORK', network, root, databaseName))
        : undefined,
    })
    environment = await environmentPromise
    // 机器流程（--defer-computer）也要播种：setup 用例只负责用 UI 建电脑并交接，
    // 拿到电脑后这里补齐 Agent/团队/代码库/任务，business 用例才有已配置的基线。
    if (options.seed) {
      await seedAcceptanceEnvironment({
        serverUrl: environment.network.serverUrl,
        humanToken: environment.humanToken,
        computerId: environment.computerId,
        fixtureRepoRoot: environment.fixtureRepoRoot,
        environmentRoot: environment.root,
        acceptanceEnvFile: options.acceptanceEnvFile,
        externalLinkUrl: environment.network.webappUrl,
      })
      const providerNote = options.acceptanceEnvFile
        ? 'Provider=真实'
        : 'Provider=占位，Agent 不能运行'
      console.log(`Seeded:  验收示例数据（${providerNote} / Agent / 团队 / 代码库 / 凭证 / 多状态任务）`)
    }
    if (!options.deferComputer && options.seed) {
      const routingEvidence = await runCliRoutingCheck({
        serverUrl: environment.network.serverUrl,
        daemonUrl: environment.network.daemonUrl,
        humanToken: environment.humanToken,
        computerToken: environment.computerToken,
        reportRoot: environment.reportRoot,
        cliEntry: join(daemonRoot, 'dist', 'cli', 'index.js'),
        cwd: repositoryRoot,
      })
      console.log(`CLI routing: ${routingEvidence.length} cases passed（Server/Daemon 双向）`)
    } else if (!options.deferComputer) {
      console.log('CLI routing: skipped（no-seed，没有 Repo / Agent）')
    }
    console.log(`Webapp:  ${environment.network.webappUrl}`)
    const loginLine = acceptanceLoginLine(
      options,
      environment.network.webappUrl,
      environment.humanCredentials,
    )
    if (loginLine) console.log(loginLine)
    console.log(`Server:  ${environment.network.serverUrl}`)
    console.log(`Daemon:  ${environment.network.daemonUrl}`)
    console.log(`Manifest: ${environment.manifestPath}`)
    console.log(`Stop:    kill -INT ${process.pid}`)
    console.log(
      buildMarker('LOCAL_ACCEPTANCE_READY', environment.network, environment.root, environment.databaseName),
    )
    await environment.unexpectedExit
  } catch (error) {
    await cleanupPreservingError(cleanup, error)
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runLocalAcceptance().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
