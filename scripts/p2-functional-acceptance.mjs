import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createServer } from 'node:net'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { resolveAcceptanceNetwork } from './local-acceptance.mjs'
import { repositoryRoot, runCommand, setupWebapp, startEnvironment } from './p2-acceptance/environment.mjs'
import { scenario1 } from './p2-acceptance/scenario-1.mjs'
import { scenario3 } from './p2-acceptance/scenario-3.mjs'
import { scenario5 } from './p2-acceptance/scenario-5.mjs'
import { scenario6 } from './p2-acceptance/scenario-6.mjs'
import { scenario8 } from './p2-acceptance/scenario-8.mjs'
import { scenario10 } from './p2-acceptance/scenario-10.mjs'
import { scenario2, scenario4 } from './p2-acceptance/scenarios-2-4.mjs'

const REQUIRED_SCENARIOS = [1, 2, 3, 4, 5, 6, 8, 10]
const ALLOWED_ENV_KEYS = new Set([
  'ACCEPTANCE_ANTHROPIC_API_KEY',
  'ACCEPTANCE_OPENAI_API_KEY',
  'ACCEPTANCE_OPENAI_RESPONSE_API_KEY',
])

export function parseArguments(argv) {
  let acceptanceEnvFile
  let githubRepo
  let serverPort
  let daemonPort
  let webappPort
  for (const argument of argv) {
    if (argument.startsWith('--acceptance-env-file=')) {
      if (acceptanceEnvFile) throw new Error('acceptance-env-file must be specified once')
      acceptanceEnvFile = argument.slice('--acceptance-env-file='.length)
    } else if (argument.startsWith('--github-repo=')) {
      if (githubRepo) throw new Error('github-repo must be specified once')
      githubRepo = argument.slice('--github-repo='.length)
    } else if (/^--(?:server|daemon|webapp)-port=/.test(argument)) {
      const [name, rawValue] = argument.slice(2).split('=', 2)
      const port = Number(rawValue)
      if (!/^\d+$/.test(rawValue) || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`${name} must be an integer from 1 to 65535`)
      }
      const key = name === 'server-port' ? 'serverPort' : name === 'daemon-port' ? 'daemonPort' : 'webappPort'
      if ({ serverPort, daemonPort, webappPort }[key] !== undefined) throw new Error(`${name} must be specified once`)
      if (key === 'serverPort') serverPort = port
      else if (key === 'daemonPort') daemonPort = port
      else webappPort = port
    } else {
      throw new Error(`Unknown argument: ${argument}`)
    }
  }
  if (!acceptanceEnvFile) throw new Error('acceptance-env-file is required')
  if (!isAbsolute(acceptanceEnvFile)) throw new Error('acceptance-env-file must be absolute')
  if (!githubRepo) throw new Error('github-repo is required')
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(githubRepo)) {
    throw new Error('github-repo must be owner/name')
  }
  const ports = [serverPort, daemonPort, webappPort].filter((port) => port !== undefined)
  if (new Set(ports).size !== ports.length) throw new Error('Service ports must be distinct')
  return { acceptanceEnvFile, githubRepo, serverPort, daemonPort, webappPort }
}

export function resolveP2Network(options, reservePort) {
  return resolveAcceptanceNetwork(
    {
      host: '127.0.0.1',
      serverPort: options.serverPort,
      daemonPort: options.daemonPort,
      webappPort: options.webappPort,
    },
    reservePort,
  )
}

export async function loadAcceptanceEnvironment(path) {
  const metadata = await stat(path)
  if (!metadata.isFile()) throw new Error('acceptance environment must be a regular file')
  if ((metadata.mode & 0o077) !== 0) throw new Error('acceptance environment permissions must not exceed 0600')
  const result = {}
  for (const [index, line] of (await readFile(path, 'utf8')).split(/\r?\n/).entries()) {
    if (!line || line.startsWith('#')) continue
    const separator = line.indexOf('=')
    if (separator <= 0) throw new Error(`Invalid acceptance environment line ${index + 1}`)
    const key = line.slice(0, separator)
    const value = line.slice(separator + 1)
    if (!ALLOWED_ENV_KEYS.has(key)) throw new Error(`Unknown acceptance environment key: ${key}`)
    if (Object.hasOwn(result, key)) throw new Error(`Duplicate acceptance environment key: ${key}`)
    if (!value) throw new Error(`Empty acceptance environment value: ${key}`)
    result[key] = value
  }
  if (Object.keys(result).length === 0) throw new Error('acceptance environment has no provider keys')
  return result
}

export function redactText(value, secrets) {
  let redacted = String(value)
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(secret).join('[REDACTED]')
  }
  return redacted
}

export function summarizeAcceptanceError(error, secrets = []) {
  const lines = []
  const visit = (current, label) => {
    const message = current instanceof Error ? current.message : String(current)
    lines.push(`${label}${message}`)
    if (current instanceof AggregateError) {
      current.errors.forEach((nested, index) => visit(nested, `[${index + 1}] `))
    }
    if (current instanceof Error && current.cause) {
      visit(current.cause, 'caused by: ')
    }
  }
  visit(error, '')
  return redactText(lines.join('\n'), secrets)
}

export function assertCompleteReport(report) {
  const ids = Array.isArray(report?.scenarios) ? report.scenarios.map((scenario) => scenario?.id) : []
  if (ids.join(',') !== REQUIRED_SCENARIOS.join(',')) {
    throw new Error(`report scenarios must be exactly ${REQUIRED_SCENARIOS.join(',')}`)
  }
  if (report.scenarios.some((scenario) => scenario?.ok !== true)) {
    throw new Error('every report scenario must pass')
  }
  if (report.cleanup?.ok !== true || report.secretScan?.ok !== true) {
    throw new Error('report cleanup and secret scan must pass')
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

async function assertCleanup(root, ports) {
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

async function gitSha() {
  return (await runCommand('git', ['rev-parse', 'HEAD'], { label: 'git rev-parse HEAD' })).stdout.trim()
}

export function assertSecretsAbsent(value, secrets) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  const text = serialized ?? ''
  for (const secret of secrets) {
    if (secret && text.includes(secret)) throw new Error('acceptance output contains a provider credential')
  }
}

export async function runScenario(id, operation) {
  try {
    return await operation()
  } catch (error) {
    throw new Error(`scenario #${id} failed`, { cause: error })
  }
}

const scenarioImplementations = {
  scenario1,
  scenario2,
  scenario3,
  scenario4,
  scenario5,
  scenario6,
  scenario8,
  scenario10,
  setupWebapp,
}

export async function runP2ScenarioSequence(
  environment,
  options,
  acceptedEnvironment,
  runId,
  implementations = scenarioImplementations,
) {
  const results = []
  results.push(
    await runScenario(1, () =>
      implementations.scenario1(environment, options.githubRepo, acceptedEnvironment),
    ),
  )
  await environment.page.goto(environment.webappUrl)
  await implementations.setupWebapp(environment)
  results.push(await runScenario(2, () => implementations.scenario2(environment)))
  results.push(await runScenario(3, () => implementations.scenario3(environment, runId)))
  results.push(await runScenario(4, () => implementations.scenario4(environment, runId)))
  results.push(await runScenario(5, () => implementations.scenario5(environment)))
  results.push(await runScenario(6, () => implementations.scenario6(environment)))
  results.push(
    await runScenario(8, () => implementations.scenario8(environment, acceptedEnvironment)),
  )
  results.push(await runScenario(10, () => implementations.scenario10(environment)))
  return results
}

export async function runP2FunctionalAcceptance(argv = process.argv.slice(2)) {
  const options = parseArguments(argv)
  const acceptedEnvironment = await loadAcceptanceEnvironment(options.acceptanceEnvFile)
  const secrets = Object.values(acceptedEnvironment)
  const network = await resolveP2Network(options)
  const startedAt = new Date().toISOString()
  const sha = await gitSha()
  const runId = `${Date.now().toString(36)}-${process.pid}`
  let environment
  let root
  let scenarios
  let failure
  try {
    environment = await startEnvironment({ network, build: true })
    root = environment.root
    scenarios = await runP2ScenarioSequence(
      environment,
      options,
      acceptedEnvironment,
      runId,
    )
  } catch (error) {
    failure = error
  }

  if (environment) {
    try {
      await environment.cleanup()
      await assertCleanup(root, [network.serverPort, network.daemonPort, network.webappPort])
    } catch (error) {
      failure = failure ? new AggregateError([failure, error], 'acceptance and cleanup failed') : error
    }
    try {
      const capturedOutput = environment.children
        .flatMap((child) => child.acceptanceLog ?? [])
        .map((chunk) => chunk.toString('utf8'))
        .join('')
      assertSecretsAbsent(capturedOutput, secrets)
      assertSecretsAbsent(scenarios, secrets)
    } catch (error) {
      failure = failure ? new AggregateError([failure, error], 'acceptance and output scan failed') : error
    }
  }
  if (failure) {
    if (failure instanceof Error) {
      failure.acceptanceSummary = summarizeAcceptanceError(failure, secrets)
    }
    throw failure
  }

  const report = assertCompleteReport({
    gitSha: sha,
    startedAt,
    finishedAt: new Date().toISOString(),
    scenarios,
    cleanup: { ok: true, ports: [network.serverPort, network.daemonPort, network.webappPort], rootRemoved: true },
    secretScan: { ok: true },
  })
  assertSecretsAbsent(report, secrets)
  const artifacts = join(repositoryRoot, 'artifacts')
  await mkdir(artifacts, { recursive: true })
  const reportPath = join(artifacts, `p2-acceptance-${sha.slice(0, 12)}-${runId}.json`)
  await writeFile(reportPath, `${redactText(JSON.stringify(report, null, 2), secrets)}\n`, {
    mode: 0o600,
    flag: 'wx',
  })
  return { report, reportPath }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runP2FunctionalAcceptance().catch((error) => {
    console.error(error?.acceptanceSummary ?? (error instanceof Error ? error.message : error))
    process.exitCode = 1
  })
}
