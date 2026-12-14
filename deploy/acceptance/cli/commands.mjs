import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access as fsAccess, mkdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  runLocalAcceptance,
  startLocalAcceptanceEnvironment,
} from '../environment/local-environment.mjs'
import { parseEnvironmentArguments } from '../environment/network.mjs'
import { waitForWebSocketReady } from '../environment/readiness.mjs'
import { readVerificationManifest } from '../environment/target-manifest.mjs'
import {
  acceptanceStatus,
  AcceptanceInvalidError,
  AcceptanceUnavailableError,
} from '../verifier/acceptance-errors.mjs'
import { ProductClient } from '../verifier/product-client.mjs'
import { loadHumanCredentials } from '../verifier/human-credentials.mjs'
import { loadProviderConfig } from '../verifier/provider-config.mjs'
import { readRuntimeInfoWithConvergence } from '../verifier/runtime-info.mjs'
import { runRuntimeSuite } from '../verifier/runtime-suite.mjs'
import {
  aggregateSuiteStatus,
  writeSuiteReport,
} from '../verifier/suite-report.mjs'

const execFileAsync = promisify(execFile)
const repositoryRoot = fileURLToPath(new URL('../../../', import.meta.url))

function assertRevision(value) {
  if (!/^[0-9a-f]{40}$/u.test(value)) throw new Error('Verifier revision is invalid')
  return value
}

export async function resolveVerifierRevision({
  environment = process.env,
  readBundleInfo = async () =>
    JSON.parse(await readFile(new URL('../build-info.json', import.meta.url), 'utf8')),
  readGitRevision = async () => {
    const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot })
    return stdout.trim()
  },
  // 与发布守卫 deploy/build-products.mjs 同一判据：工作区相对 HEAD 有任何非忽略改动
  // （含未跟踪文件）就算脏。未跟踪文件也可能进入被测代码，例如 server/drizzle 下新增的
  // 迁移 SQL 会在 Server 启动时被读取执行。gitignore 的构建产物不算。
  readGitStatus = async () => {
    const { stdout } = await execFileAsync(
      'git',
      ['status', '--porcelain', '--untracked-files=normal'],
      { cwd: repositoryRoot },
    )
    return stdout
  },
} = {}) {
  if (environment.BEECODEAI_VERIFIER_REVISION) {
    return assertRevision(environment.BEECODEAI_VERIFIER_REVISION)
  }
  try {
    const info = await readBundleInfo()
    if (info?.schemaVersion !== 1 || typeof info.gitSha !== 'string') {
      throw new Error('Controller bundle build-info is invalid')
    }
    return assertRevision(info.gitSha)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const revision = assertRevision(await readGitRevision())
  return (await readGitStatus()).trim() !== '' ? `${revision}-dirty` : revision
}

async function verifierRevision() {
  return await resolveVerifierRevision()
}

export async function createAuthenticatedClient({
  serverUrl,
  humanEnvFile,
  Client = ProductClient,
  loadCredentials = loadHumanCredentials,
}) {
  const publicClient = new Client({ serverUrl })
  const session = await publicClient.login(await loadCredentials(humanEnvFile))
  if (typeof session?.token !== 'string' || session.token.length === 0) {
    throw new Error('auth/login returned no Human Session token')
  }
  return new Client({ serverUrl, token: session.token })
}

export function assertTargetRevision(target, revision) {
  if (target?.mode === 'formal-artifact' && target.artifact?.gitSha !== revision) {
    throw new Error('Verifier and formal target use different Git revisions')
  }
}

export function assertFormalTargetComputer(manifest, { computer, health, status }) {
  if (computer.id !== manifest.computerId || status.computerId !== manifest.computerId) {
    throw new AcceptanceInvalidError('Formal target Computer identity does not match Server facts')
  }
  if (!computer.platform || !computer.arch) {
    throw new AcceptanceUnavailableError(
      'Formal target Computer platform or architecture is unavailable',
    )
  }
  if (computer.platform !== manifest.platform || computer.arch !== manifest.architecture) {
    throw new AcceptanceInvalidError(
      'Formal target platform or architecture does not match Computer facts',
    )
  }
  if (status.buildId !== manifest.artifact.buildId) {
    throw new AcceptanceInvalidError('Formal target Daemon Build ID does not match Computer status')
  }
  if (health.buildId !== manifest.artifact.buildId) {
    throw new AcceptanceInvalidError('Formal target Server Build ID does not match Server health')
  }
}

async function runVerifier(
  options,
  manifest,
  runtimeClient,
  resolvedRevision,
  runtimeType = options.runtimeType,
) {
  const providerConfig = await loadProviderConfig(options.envFile, runtimeType)
  const client =
    runtimeClient ??
    (await createAuthenticatedClient({
      serverUrl: manifest.serverUrl,
      humanEnvFile: options.humanEnvFile,
    }))
  if (typeof client.token !== 'string' || client.token.length === 0) {
    throw new Error('auth/login returned no Human Session token')
  }
  const revision = resolvedRevision ?? (await verifierRevision())
  assertTargetRevision(manifest.target, revision)
  return await runRuntimeSuite({
    client,
    serverUrl: manifest.serverUrl,
    reportRoot: manifest.reportRoot,
    fixtureRepoRoot: manifest.fixtureRepoRoot,
    computerId: manifest.computerId,
    runtimeType,
    profile: options.profile,
    providerConfig,
    verifierRevision: revision,
    target: manifest.target,
  })
}

export async function environmentStartCommand(options) {
  await runLocalAcceptance(options.environmentArgs)
  return { status: 'stopped' }
}

export async function verifyCommand(options) {
  return await runVerifier(options, await readVerificationManifest(options.manifestPath))
}

/**
 * Daemon 重启预算随批量引擎数放大。
 *
 * full 每个引擎最多重启 3 次（daemon-crash-and-resume、daemon-crash-continuation、
 * daemon-graceful-continuation）；批量在同一套环境里顺序跑，总数按引擎数线性增长，
 * 否则第二个引擎之后的重启会被 supervisor 判成异常退出。quick 不重启，保持 4。
 */
export function daemonRestartsFor(runtimeCount, profile) {
  const perRuntime = profile === 'full' ? 3 : 0
  return 4 + perRuntime * Math.max(0, runtimeCount - 1)
}

function createBatchId() {
  return `batch-${Date.now()}-${process.pid}`
}

function localTarget(environment) {
  return {
    mode: 'local-source',
    targetId: environment.environmentId,
    // 仅本地源码模式：verifier 与 daemon 同机，失败时可直接读 Message Store 采集事实。
    daemonDataDir: join(environment.root, 'daemon'),
  }
}

function batchEntryFromReport(runtimeType, result, durationMs) {
  const { report, paths } = result
  const failingCase = report.cases.find((testCase) => testCase.error !== undefined)
  const error = report.setup.error ?? failingCase?.error
  return {
    runtimeType,
    status: report.status,
    setup: {
      status: report.setup.status,
      ...(report.setup.error === undefined ? {} : { error: report.setup.error }),
    },
    durationMs,
    reportJsonPath: paths.json,
    reportMarkdownPath: paths.markdown,
    ...(report.target?.runtimeVersion === undefined
      ? {}
      : { testedVersion: report.target.runtimeVersion }),
    ...(error === undefined ? {} : { error }),
    aborted: false,
  }
}

/**
 * 在已经启动的一套环境里按顺序跑完一批引擎。
 *
 * 共享的只有环境（Server/Daemon/Webapp/数据库/fixture 仓库）；每个引擎仍然建自己的
 * Provider/Agent/Team/Repo 和用例上下文，所以一个引擎的用例失败不会污染下一个。
 *
 * 失败语义：
 * - 用例失败（引擎不兼容）：记该引擎 failed，继续后面的引擎；
 * - setup 未通过（环境没起来）：中止，剩余引擎记 unavailable 并写明原因；
 * - 环境进程意外退出：当前与剩余引擎记 unavailable，suite 标 environmentFailed。
 */
export async function runRuntimeBatch({
  runtimeTypes,
  profile,
  envFile,
  environment,
  batchRoot,
  revision,
  client,
  runSuite = runRuntimeSuite,
  loadProvider = loadProviderConfig,
  now = Date.now,
}) {
  const startedAt = now()
  const suite = {
    schemaVersion: 1,
    batchId: basename(batchRoot),
    profile,
    verifierRevision: revision,
    status: 'passed',
    environmentFailed: false,
    startedAt: new Date(startedAt).toISOString(),
    runtimes: [],
  }
  const sensitiveValues = []
  let abortedReason
  let environmentExited = false
  const environmentFailure = environment.unexpectedExit.then(
    () => new Error('Environment process exited unexpectedly'),
    (error) => error,
  )
  environmentFailure.then(() => {
    environmentExited = true
  })

  for (const runtimeType of runtimeTypes) {
    if (abortedReason !== undefined) {
      suite.runtimes.push({
        runtimeType,
        status: 'unavailable',
        setup: { status: 'unavailable', error: abortedReason },
        durationMs: 0,
        aborted: true,
      })
      continue
    }
    const reportRoot = join(batchRoot, runtimeType)
    await mkdir(reportRoot, { recursive: true, mode: 0o700 })
    const runtimeStartedAt = now()
    try {
      const providerConfig = await loadProvider(envFile, runtimeType)
      sensitiveValues.push(...Object.values(providerConfig.env))
      const result = await Promise.race([
        runSuite({
          client,
          serverUrl: environment.network.serverUrl,
          reportRoot,
          fixtureRepoRoot: environment.fixtureRepoRoot,
          computerId: environment.computerId,
          runtimeType,
          profile,
          providerConfig,
          verifierRevision: revision,
          target: localTarget(environment),
        }),
        environmentFailure.then((error) => {
          throw error
        }),
      ])
      const entry = batchEntryFromReport(runtimeType, result, now() - runtimeStartedAt)
      suite.runtimes.push(entry)
      if (entry.setup.status !== 'passed') {
        abortedReason = `${runtimeType} setup=${entry.setup.status}: ${entry.setup.error ?? ''}`.trim()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 抛错说明这个引擎没有产出结论（环境半坏或 verifier 异常），不当作「引擎不兼容」：
      // 只有 invalid 保留 invalid，其余按 unavailable 记，与 setup 失败的口径一致。
      const status =
        !environmentExited && acceptanceStatus(error) === 'invalid' ? 'invalid' : 'unavailable'
      suite.runtimes.push({
        runtimeType,
        status,
        setup: { status, error: message },
        durationMs: now() - runtimeStartedAt,
        aborted: environmentExited,
      })
      if (environmentExited) {
        suite.environmentFailed = true
        abortedReason = `环境进程意外退出: ${message}`
      }
    }
  }

  suite.endedAt = new Date(now()).toISOString()
  suite.durationMs = now() - startedAt
  suite.status = aggregateSuiteStatus(suite.runtimes.map((entry) => entry.status))
  return { suite, sensitiveValues }
}

export async function runLocalCommand(options, deps = {}) {
  const {
    startEnvironment = startLocalAcceptanceEnvironment,
    runSuite = runRuntimeSuite,
    loadProvider = loadProviderConfig,
    Client = ProductClient,
    resolveRevision = verifierRevision,
  } = deps
  // 在启动环境（含产品构建）之前快照工作区：revision 描述本轮开始时的代码，
  // 也避免本轮构建产物被误判成脏。
  const revision = await resolveRevision()
  const environment = await startEnvironment(parseEnvironmentArguments(options.environmentArgs), {
    maxDaemonRestarts: daemonRestartsFor(options.runtimeTypes.length, options.profile),
  })
  let failure
  try {
    const batchRoot = join(environment.reportRoot, 'runs', createBatchId())
    const { suite, sensitiveValues } = await runRuntimeBatch({
      runtimeTypes: options.runtimeTypes,
      profile: options.profile,
      envFile: options.envFile,
      environment,
      batchRoot,
      revision,
      client: new Client({
        serverUrl: environment.network.serverUrl,
        token: environment.humanToken,
      }),
      runSuite,
      loadProvider,
    })
    const paths = await writeSuiteReport(batchRoot, suite, { sensitiveValues })
    for (const entry of suite.runtimes) {
      console.log(
        `${entry.runtimeType}: ${entry.status} (${(entry.durationMs / 1000).toFixed(1)}s)` +
          `${entry.aborted ? ' [aborted]' : ''}`,
      )
    }
    console.log(
      `[acceptance] batch status=${suite.status} environment=${suite.environmentFailed ? 'failed' : 'ok'}`,
    )
    if (suite.status !== 'passed') failure = `batch status=${suite.status}`
    return { suite, paths }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
    throw error
  } finally {
    // 失败/超时时强制保留现场（daemon session store 含 -wal、数据库），供事后诊断；
    // 不再依赖人「记得在 run 存活期快照」。
    if (failure) {
      console.error(
        `[acceptance] run did not pass (${failure}); preserving environment: ${environment.root}`,
      )
      await environment.cleanup({ keepData: true })
    } else {
      await environment.cleanup()
    }
  }
}

export async function doctorCommand(
  options,
  {
    access = fsAccess,
    loadProvider = loadProviderConfig,
    loadCredentials = loadHumanCredentials,
    waitForWs = waitForWebSocketReady,
    readManifest = readVerificationManifest,
    Client = ProductClient,
  } = {},
) {
  await loadProvider(options.envFile, options.runtimeType)
  if (Number(process.versions.node.split('.')[0]) < 26) throw new Error('Node.js 26 is required')
  if (!options.manifestPath) {
    if (!process.env.PG_DATABASE_URL || !process.env.PG_APP_DATABASE_URL) {
      throw new Error('PG_DATABASE_URL and PG_APP_DATABASE_URL are required for local mode')
    }
    return { status: 'ready', mode: 'local', runtimeType: options.runtimeType }
  }
  const manifest = await readManifest(options.manifestPath)
  await access(manifest.reportRoot, constants.W_OK)
  const bundleRoot = dirname(fileURLToPath(import.meta.url))
  for (const file of ['../bin/beecodeai-runtime-test.mjs', '../verifier/runtime-suite.mjs']) {
    await access(join(bundleRoot, file), constants.R_OK)
  }
  const serverUrl = new URL(manifest.serverUrl)
  const wsUrl = `${serverUrl.protocol === 'https:' ? 'wss:' : 'ws:'}//${serverUrl.host}/api/ws/stream`
  const client = await createAuthenticatedClient({
    serverUrl: manifest.serverUrl,
    humanEnvFile: options.humanEnvFile,
    Client,
    loadCredentials,
  })
  await waitForWs(wsUrl, manifest.serverUrl, { token: client.token })
  const [health, status, computer, runtimes] = await Promise.all([
    client.serverHealth(),
    client.computerStatus(manifest.computerId),
    client.computer(manifest.computerId),
    readRuntimeInfoWithConvergence(client, manifest.computerId),
  ])
  if (manifest.manifestType === 'formal-target') {
    assertFormalTargetComputer(manifest, { computer, health, status })
  }
  const runtime = runtimes.items?.find((item) => item.type === options.runtimeType)
  if (!runtime) {
    throw new AcceptanceUnavailableError('Target Runtime is not registered')
  }
  if (runtime.registered !== true) {
    throw new AcceptanceUnavailableError(
      runtime.unavailableReason ?? 'Target Runtime adapter is not registered',
    )
  }
  if (runtime.availability !== 'available' && !runtime.installable) {
    throw new AcceptanceUnavailableError(
      runtime.unavailableReason ?? 'Target Runtime is unavailable',
    )
  }
  return {
    status: 'ready',
    mode: 'manifest',
    runtimeType: options.runtimeType,
    computerId: status.computerId,
  }
}

export const commandHandlers = Object.freeze({
  'environment-start': environmentStartCommand,
  verify: verifyCommand,
  'run-local': runLocalCommand,
  doctor: doctorCommand,
})
