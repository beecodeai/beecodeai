import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access as fsAccess, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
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
  AcceptanceInvalidError,
  AcceptanceUnavailableError,
} from '../verifier/acceptance-errors.mjs'
import { ProductClient } from '../verifier/product-client.mjs'
import { loadHumanCredentials } from '../verifier/human-credentials.mjs'
import { loadProviderConfig } from '../verifier/provider-config.mjs'
import { readRuntimeInfoWithConvergence } from '../verifier/runtime-info.mjs'
import { runRuntimeSuite } from '../verifier/runtime-suite.mjs'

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

async function runVerifier(options, manifest, runtimeClient, resolvedRevision) {
  const providerConfig = await loadProviderConfig(options.envFile, options.runtimeType)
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
    runtimeType: options.runtimeType,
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

export async function runLocalCommand(options) {
  // 在启动环境（含产品构建）之前快照工作区：revision 描述本轮开始时的代码，
  // 也避免本轮构建产物被误判成脏。
  const revision = await verifierRevision()
  const environment = await startLocalAcceptanceEnvironment(
    parseEnvironmentArguments(options.environmentArgs),
  )
  let failure
  try {
    const result = await Promise.race([
      runVerifier(
        options,
        {
          serverUrl: environment.network.serverUrl,
          reportRoot: environment.reportRoot,
          fixtureRepoRoot: environment.fixtureRepoRoot,
          computerId: environment.computerId,
          target: {
            mode: 'local-source',
            targetId: environment.environmentId,
            // 仅本地源码模式：verifier 与 daemon 同机，失败时可直接读 Message Store 采集事实。
            daemonDataDir: join(environment.root, 'daemon'),
          },
        },
        new ProductClient({
          serverUrl: environment.network.serverUrl,
          token: environment.humanToken,
        }),
        revision,
      ),
      environment.unexpectedExit,
    ])
    if (result?.report?.status && result.report.status !== 'passed') {
      failure = `verifier report status=${result.report.status}`
    }
    return result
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
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 is required')
  if (!options.manifestPath) {
    if (!process.env.PG17_DATABASE_URL || !process.env.PG17_APP_DATABASE_URL) {
      throw new Error('PG17_DATABASE_URL and PG17_APP_DATABASE_URL are required for local mode')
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
