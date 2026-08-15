import { mkdir, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  assertSecretsAbsent,
  loadAcceptanceEnvironment,
  parseArguments,
  redactText,
  resolveP2Network,
} from './p2-functional-acceptance.mjs'
import { repositoryRoot, runCommand, startEnvironment } from './p2-acceptance/environment.mjs'
import { scenario1 } from './p2-acceptance/scenario-1.mjs'
import { enumeratePublicApiInventory } from './st7-acceptance/inventory.mjs'
import { runCliMatrix } from './st7-acceptance/cli-matrix.mjs'
import { runGovernanceScenario } from './st7-acceptance/governance.mjs'

export const INTEGRATION_BASE_SHA = 'f44b36479b9e97ca5e3890f350d0b98a0299e6c9'

function sorted(values) {
  return [...values].sort((a, b) => a.localeCompare(b))
}

export function assertCompleteSt7Report(report, inventory) {
  const actualIds = sorted(report.cliCommands?.map((entry) => entry?.id) ?? [])
  const expectedIds = sorted(inventory.cli.map((entry) => entry.id))
  if (JSON.stringify(actualIds) !== JSON.stringify(expectedIds)) {
    throw new Error('CLI report IDs do not match mechanical inventory')
  }
  if (report.cliCommands.some((entry) => entry?.ok !== true)) {
    throw new Error('every CLI report entry must pass')
  }
  if (
    report.cliCommands.some(
      (entry) =>
        !entry?.success ||
        !entry?.error ||
        entry.error.exitCode === 0 ||
        entry.error.sideEffectsUnchanged !== true ||
        !entry.success.requests ||
        !entry.error.requests,
    )
  ) {
    throw new Error('every CLI command requires success and error contract evidence')
  }
  for (const surface of ['cli', 'webapp', 'server', 'daemon']) {
    const actual = sorted(report.sourceInventory?.[surface] ?? [])
    const expected = sorted(inventory[surface].map((entry) => entry.id))
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`${surface} source inventory does not match mechanical inventory`)
    }
  }
  if (
    report.governance?.ok !== true ||
    report.cleanup?.ok !== true ||
    report.secretScan?.ok !== true
  ) {
    throw new Error('governance, cleanup, and secret scan must pass')
  }
  return report
}

function portAvailable(port) {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  })
}

export async function assertSt7Cleanup(root, ports) {
  await Promise.all(ports.map(portAvailable))
  await stat(root).then(
    () => {
      throw new Error(`acceptance root still exists: ${root}`)
    },
    (error) => {
      if (error?.code !== 'ENOENT') throw error
    },
  )
}

async function currentGitSha() {
  return (await runCommand('git', ['rev-parse', 'HEAD'], { label: 'git rev-parse HEAD' })).stdout.trim()
}

function sourceInventory(inventory) {
  return Object.fromEntries(
    ['cli', 'webapp', 'server', 'daemon'].map((surface) => [
      surface,
      inventory[surface].map((entry) => entry.id),
    ]),
  )
}

export async function runSt7FunctionalAcceptance(argv = process.argv.slice(2), overrides = {}) {
  const options = overrides.options ?? parseArguments(argv)
  const acceptedEnvironment =
    overrides.acceptedEnvironment ?? (await loadAcceptanceEnvironment(options.acceptanceEnvFile))
  const secrets = Object.values(acceptedEnvironment)
  const network = overrides.network ?? (await resolveP2Network(options))
  const gitSha = overrides.gitSha ?? (await currentGitSha())
  const inventory = overrides.inventory ?? (await enumeratePublicApiInventory(repositoryRoot))
  const start = overrides.startEnvironment ?? startEnvironment
  const runGithub = overrides.runGithubScenario ?? scenario1
  const runMatrix = overrides.runCliMatrix ?? runCliMatrix
  const runGovernance = overrides.runGovernanceScenario ?? runGovernanceScenario
  const assertCleanup = overrides.assertCleanup ?? assertSt7Cleanup
  const startedAt = new Date().toISOString()
  const runId = `${Date.now().toString(36)}-${process.pid}`
  let environment
  let root
  let github
  let cliCommands
  let governance
  let failure
  try {
    environment = await start({ network, build: true })
    root = environment.root
    github = await runGithub(environment, options.githubRepo, acceptedEnvironment)
    cliCommands = await runMatrix(environment, {
      githubScenario: github,
      acceptedEnvironment,
      inventory,
    })
    governance = await runGovernance(environment, { acceptedEnvironment, githubRepo: options.githubRepo })
  } catch (error) {
    failure = error
  }

  if (environment) {
    try {
      await environment.cleanup()
      await assertCleanup(root, [network.serverPort, network.daemonPort, network.webappPort])
    } catch (error) {
      failure = failure ? new AggregateError([failure, error], 'ST-7 acceptance and cleanup failed') : error
    }
    try {
      const capturedOutput = environment.children
        .flatMap((child) => child.acceptanceLog ?? [])
        .map((chunk) => chunk.toString('utf8'))
        .join('')
      assertSecretsAbsent(capturedOutput, secrets)
      assertSecretsAbsent({ github, cliCommands, governance }, secrets)
    } catch (error) {
      failure = failure
        ? new AggregateError([failure, error], 'ST-7 acceptance and secret scan failed')
        : error
    }
  }
  if (failure) throw failure

  const report = assertCompleteSt7Report(
    {
      schemaVersion: 1,
      gitSha,
      integrationBaseSha: INTEGRATION_BASE_SHA,
      startedAt,
      finishedAt: new Date().toISOString(),
      nodeVersion: process.version,
      environment: {
        serverPort: network.serverPort,
        daemonPort: network.daemonPort,
        webappPort: network.webappPort,
      },
      githubRepository: options.githubRepo,
      sourceInventory: sourceInventory(inventory),
      cliCommands,
      github,
      governance,
      cleanup: {
        ok: true,
        ports: [network.serverPort, network.daemonPort, network.webappPort],
        rootRemoved: true,
      },
      secretScan: { ok: true },
    },
    inventory,
  )
  assertSecretsAbsent(report, secrets)
  if (overrides.writeReport === false) return { report, reportPath: null }
  const artifacts = join(repositoryRoot, 'artifacts')
  await mkdir(artifacts, { recursive: true })
  const reportPath = join(artifacts, `st7-acceptance-${gitSha.slice(0, 12)}-${runId}.json`)
  await writeFile(reportPath, `${redactText(JSON.stringify(report, null, 2), secrets)}\n`, {
    mode: 0o600,
    flag: 'wx',
  })
  return { report, reportPath }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runSt7FunctionalAcceptance()
    .then(({ reportPath }) => console.log(reportPath))
    .catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
}
