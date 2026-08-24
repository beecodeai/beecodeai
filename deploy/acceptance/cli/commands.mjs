import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseEnvironmentArguments } from '../environment/network.mjs'
import {
  runLocalAcceptance,
  startLocalAcceptanceEnvironment,
} from '../environment/local-environment.mjs'
import { readEnvironmentManifest } from '../environment/manifest.mjs'
import { ProductClient } from '../verifier/product-client.mjs'
import { loadProviderConfig } from '../verifier/provider-config.mjs'
import { runRuntimeSuite } from '../verifier/runtime-suite.mjs'

const execFileAsync = promisify(execFile)

async function verifierRevision() {
  if (process.env.BEECODEAI_VERIFIER_REVISION) return process.env.BEECODEAI_VERIFIER_REVISION
  const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], {
    cwd: new URL('../../../', import.meta.url),
  })
  const revision = stdout.trim()
  if (!/^[0-9a-f]{40}$/u.test(revision)) throw new Error('Verifier revision is unavailable')
  return revision
}

async function runVerifier(options, manifest) {
  const providerConfig = await loadProviderConfig(options.envFile, options.runtimeType)
  const client = new ProductClient({ serverUrl: manifest.serverUrl })
  return await runRuntimeSuite({
    client,
    serverUrl: manifest.serverUrl,
    reportRoot: manifest.reportRoot,
    fixtureRepoRoot: manifest.fixtureRepoRoot,
    computerId: manifest.computerId,
    runtimeType: options.runtimeType,
    profile: options.profile,
    providerConfig,
    verifierRevision: await verifierRevision(),
  })
}

export async function environmentStartCommand(options) {
  await runLocalAcceptance(options.environmentArgs)
  return { status: 'stopped' }
}

export async function verifyCommand(options) {
  return await runVerifier(options, await readEnvironmentManifest(options.manifestPath))
}

export async function runLocalCommand(options) {
  const environment = await startLocalAcceptanceEnvironment(
    parseEnvironmentArguments(options.environmentArgs),
  )
  try {
    return await Promise.race([
      runVerifier(options, {
        serverUrl: environment.network.serverUrl,
        reportRoot: environment.reportRoot,
        fixtureRepoRoot: environment.fixtureRepoRoot,
        computerId: environment.computerId,
      }),
      environment.unexpectedExit,
    ])
  } finally {
    await environment.cleanup()
  }
}

export async function doctorCommand(options) {
  await loadProviderConfig(options.envFile, options.runtimeType)
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 is required')
  if (!options.manifestPath) {
    if (!process.env.PG17_DATABASE_URL || !process.env.PG17_APP_DATABASE_URL) {
      throw new Error('PG17_DATABASE_URL and PG17_APP_DATABASE_URL are required for local mode')
    }
    return { status: 'ready', mode: 'local', runtimeType: options.runtimeType }
  }
  const manifest = await readEnvironmentManifest(options.manifestPath)
  const client = new ProductClient({ serverUrl: manifest.serverUrl })
  const [computer, runtimes] = await Promise.all([
    client.computerStatus(manifest.computerId),
    client.runtimeInfo(manifest.computerId),
  ])
  const runtime = runtimes.items?.find((item) => item.type === options.runtimeType)
  if (!runtime || runtime.availability !== 'available') {
    throw new Error(runtime?.unavailableReason ?? 'Target Runtime is unavailable')
  }
  return {
    status: 'ready',
    mode: 'manifest',
    runtimeType: options.runtimeType,
    computerId: computer.computerId,
  }
}

export const commandHandlers = Object.freeze({
  'environment-start': environmentStartCommand,
  verify: verifyCommand,
  'run-local': runLocalCommand,
  doctor: doctorCommand,
})
