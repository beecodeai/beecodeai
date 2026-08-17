import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { delimiter, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

const PUBLIC_COMMANDS = [
  'daemon',
  'repo',
  'task',
  'comment',
  'pr',
  'agent',
  'session',
  'attachment',
  'config',
  'credential',
  'heavy',
  'model-provider',
  'memory',
  'collection',
  'runtime',
  'usage',
]

function option(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

const binary = resolve(option('--binary', 'dist/production/beecodeai-linux-x64'))

function shellQuote(value) {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}
const samples = Number(option('--samples', '100'))
const warmup = Number(option('--warmup', '10'))
const thresholdMs = Number(option('--threshold-ms', '50'))
if (![samples, warmup, thresholdMs].every(Number.isFinite) || samples <= 0 || warmup < 0) {
  throw new Error('samples, warmup and threshold must be valid positive numbers')
}

function percentile(values, fraction) {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.ceil(sorted.length * fraction) - 1]
}

function run(args, env, command = binary) {
  return new Promise((resolveRun, reject) => {
    const started = performance.now()
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: 'ignore',
    })
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code !== 0) {
        reject(new Error(`${args.join(' ')} exited with ${code ?? signal}`))
        return
      }
      resolveRun(performance.now() - started)
    })
  })
}

function shuffled(items, round) {
  const result = [...items]
  let state = (0x9e3779b9 ^ round) >>> 0
  for (let index = result.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const selected = state % (index + 1)
    ;[result[index], result[selected]] = [result[selected], result[index]]
  }
  return result
}

async function runBalancedRounds(cases, rounds, onSample) {
  for (let round = 0; round < rounds; round += 1) {
    for (const testCase of shuffled(cases, round)) {
      const duration = await run(testCase.args, testCase.env, testCase.command)
      onSample?.(testCase, duration)
    }
  }
}

const server = createServer((request, response) => {
  if (request.method !== 'POST' || request.url !== '/api/task/get') {
    response.writeHead(404).end()
    return
  }
  request.resume()
  response.writeHead(200, { 'Content-Type': 'application/json' })
  response.end(
    JSON.stringify({
      id: 1,
      status: 'open',
      privilegedMode: true,
      agentIds: [1],
      executorAgentId: 1,
    }),
  )
})
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
const address = server.address()
if (!address || typeof address === 'string') throw new Error('benchmark server failed to bind')
const serverUrl = `http://127.0.0.1:${address.port}`
const context = Buffer.from(
  JSON.stringify({ serverUrl, daemonUrl: serverUrl, sessionId: 1, agentId: 1, taskId: 1 }),
).toString('base64url')
const env = { BEECODEAI_SESSION_CONTEXT: context }

mkdirSync(resolve('tmp'), { recursive: true })
const wrapperRoot = mkdtempSync(resolve('tmp/cli-startup-benchmark-'))
const wrappersDir = resolve(wrapperRoot, 'wrappers')
const realBinDir = resolve(wrapperRoot, 'real-bin')
mkdirSync(wrappersDir)
mkdirSync(realBinDir)
const fakeGh = resolve(realBinDir, 'gh')
const wrapperGh = resolve(wrappersDir, 'gh')
writeFileSync(fakeGh, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 })
writeFileSync(
  resolve(wrappersDir, 'beecodeai'),
  `#!/usr/bin/env bash\nset -euo pipefail\nexec ${shellQuote(binary)} "$@"\n`,
  { mode: 0o755 },
)
writeFileSync(
  wrapperGh,
  `#!/usr/bin/env bash
# gh guard wrapper — rendered by daemon
set -euo pipefail
REAL="$(beecodeai __internal guard gh -- "$@")" || exit $?
exec "$REAL" "$@"
`,
  { mode: 0o755 },
)
const wrapperEnv = {
  ...env,
  PATH: [wrappersDir, realBinDir, process.env.PATH ?? ''].join(delimiter),
}

const cases = [
  { name: 'root-version', args: ['--version'] },
  { name: 'root-help', args: ['--help'] },
  { name: 'root-no-arguments', args: [] },
  ...PUBLIC_COMMANDS.map((command) => ({
    name: `${command}-help`,
    args: [command, '--help'],
  })),
  { name: 'task-get-localhost-rpc', args: ['--json', 'task', 'get', '--id', '1'], env },
  { name: 'guard-safe', args: ['__internal', 'guard', 'git', '--', 'status'], env },
  {
    name: 'guard-danger-localhost-rpc',
    args: ['__internal', 'guard', 'gh', '--', 'pr', 'merge', '1'],
    env,
  },
  {
    name: 'guard-wrapper-danger-localhost-rpc',
    command: wrapperGh,
    args: ['pr', 'merge', '1'],
    env: wrapperEnv,
  },
]

try {
  await runBalancedRounds(cases, warmup)
  const durationsByName = new Map(cases.map((testCase) => [testCase.name, []]))
  await runBalancedRounds(cases, samples, (testCase, duration) => {
    durationsByName.get(testCase.name).push(duration)
  })
  const results = cases.map((testCase) => {
    const durations = durationsByName.get(testCase.name)
    return {
      name: testCase.name,
      args: testCase.args,
      samples,
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      p99Ms: percentile(durations, 0.99),
      maxMs: Math.max(...durations),
    }
  })
  const failures = results.filter((result) => result.p95Ms >= thresholdMs)
  console.log(
    JSON.stringify(
      {
        binary,
        thresholdMs,
        samples,
        warmup,
        samplingStrategy: 'deterministic-balanced-rounds',
        platform: process.platform,
        architecture: process.arch,
        results,
      },
      null,
      2,
    ),
  )
  if (failures.length > 0) {
    throw new Error(`p95 threshold failed: ${failures.map((result) => result.name).join(', ')}`)
  }
} finally {
  rmSync(wrapperRoot, { recursive: true, force: true })
  server.closeAllConnections()
  await new Promise((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose())),
  )
}
