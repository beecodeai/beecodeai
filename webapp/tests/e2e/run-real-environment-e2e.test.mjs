import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import {
  observeLines,
  parseComputerCreatedMarker,
  parseRunnerArguments,
  runRealEnvironmentE2E,
  stopOwnedChild,
} from './run-real-environment-e2e.mjs'

test('parseRunnerArguments requires one absolute acceptance env file', () => {
  assert.deepEqual(parseRunnerArguments(['--acceptance-env-file=/tmp/acceptance.env']), {
    acceptanceEnvFile: '/tmp/acceptance.env',
    keepData: false,
  })
  assert.deepEqual(
    parseRunnerArguments(['--keep-data', '--acceptance-env-file=/tmp/acceptance.env']),
    { acceptanceEnvFile: '/tmp/acceptance.env', keepData: true },
  )
  assert.throws(() => parseRunnerArguments([]), /--acceptance-env-file is required/)
  assert.throws(
    () => parseRunnerArguments(['--acceptance-env-file=relative.env']),
    /must be absolute/,
  )
  assert.throws(
    () =>
      parseRunnerArguments([
        '--acceptance-env-file=/tmp/one.env',
        '--acceptance-env-file=/tmp/two.env',
      ]),
    /exactly once/,
  )
  assert.throws(
    () => parseRunnerArguments(['--acceptance-env-file=/tmp/a.env', '--unknown']),
    /Unknown argument/,
  )
})

test('parseComputerCreatedMarker ignores normal output and validates the exact JSON frame', () => {
  assert.equal(parseComputerCreatedMarker('ordinary Playwright output'), null)
  assert.deepEqual(
    parseComputerCreatedMarker('ST5_COMPUTER_CREATED {"computerId":"computer-123"}'),
    { computerId: 'computer-123' },
  )
  assert.throws(() => parseComputerCreatedMarker('ST5_COMPUTER_CREATED nope'), /invalid JSON/)
  assert.throws(
    () => parseComputerCreatedMarker('ST5_COMPUTER_CREATED {"computerId":""}'),
    /invalid computerId/,
  )
  assert.throws(
    () =>
      parseComputerCreatedMarker('ST5_COMPUTER_CREATED {"computerId":"computer-123","extra":true}'),
    /unexpected fields/,
  )
})

test('observeLines reports parser failures instead of throwing outside the runner cleanup path', async () => {
  const stream = new PassThrough()
  const observed = []
  const failure = new Promise((resolve) => {
    observeLines(stream, {
      write: () => {},
      onLine: (line) => {
        observed.push(line)
        throw new Error('malformed marker')
      },
      onError: resolve,
    })
  })
  stream.end('ST5_COMPUTER_CREATED nope\n')
  await assert.rejects(
    Promise.resolve(await failure).then((error) => {
      throw error
    }),
    /malformed marker/,
  )
  assert.deepEqual(observed, ['ST5_COMPUTER_CREATED nope'])
})

test('stopOwnedChild escalates after a bounded TERM and waits for the owned process exit', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1000)",
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  )
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.stdout.once('data', resolve)
  })
  await stopOwnedChild(child, 'test child', 10)
  assert.equal(child.signalCode, 'SIGKILL')
})

async function allocatePorts(count) {
  const servers = []
  const ports = []
  for (let index = 0; index < count; index += 1) {
    const server = createServer()
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    ports.push(server.address().port)
    servers.push(server)
  }
  await Promise.all(
    servers.map((server) => new Promise((resolve) => server.close(() => resolve()))),
  )
  return ports
}

const environmentFixture = `
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
const [root, mode, rawPorts, keep, readySentinel] = process.argv.slice(2)
const ports = rawPorts.split(',').map(Number)
await mkdir(root, { recursive: true })
const servers = []
for (const port of ports) {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  servers.push(server)
}
let stopping = false
async function cleanup(code) {
  if (stopping) return
  stopping = true
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  if (keep !== 'true') await rm(root, { recursive: true, force: true })
  process.exit(code)
}
process.on('SIGTERM', () => void cleanup(143))
console.log('Data:    ' + root + (keep === 'true' ? ' (kept on stop)' : ' (removed on stop)'))
console.log('Local acceptance web setup is ready')
if (mode === 'environment-early') setTimeout(() => void cleanup(3), 25)
process.stdin.setEncoding('utf8')
let input = ''
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  if (input !== 'computer-test\\n') {
    void cleanup(4)
    return
  }
  setTimeout(async () => {
    await writeFile(readySentinel, 'ready')
    console.log('Local acceptance environment is ready')
  }, 30)
})
setInterval(() => {}, 1000)
`

const playwrightFixture = `
import { access } from 'node:fs/promises'
const [phase, mode, readySentinel, expectedComputerId] = process.argv.slice(2)
console.log('PLAYWRIGHT_PHASE ' + phase)
if (phase === 'setup') {
  if (mode === 'normal' || mode === 'nonzero' || mode === 'business-nonzero' || mode === 'hang') {
    console.log('ST5_COMPUTER_CREATED {"computerId":"computer-test"}')
    if (mode !== 'hang') setTimeout(() => process.exit(mode === 'nonzero' ? 2 : 0), 20)
  } else if (mode === 'malformed') {
    console.log('ST5_COMPUTER_CREATED nope')
  } else if (mode === 'duplicate') {
    console.log('ST5_COMPUTER_CREATED {"computerId":"computer-test"}')
    console.log('ST5_COMPUTER_CREATED {"computerId":"computer-test"}')
  }
} else if (phase === 'business') {
  if (expectedComputerId !== 'computer-test') process.exit(6)
  try {
    await access(readySentinel)
  } catch {
    console.error('business phase started before full readiness')
    process.exit(7)
  }
  if (mode === 'business-nonzero') process.exit(8)
  if (mode !== 'hang') process.exit(0)
}
setInterval(() => {}, 1000)
`

test('runner cleanup covers normal, Playwright failure, malformed/duplicate marker and environment exit', async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'st5-runner-fixture-'))
  const environmentScript = join(fixtureRoot, 'environment.mjs')
  const playwrightScript = join(fixtureRoot, 'playwright.mjs')
  await writeFile(environmentScript, environmentFixture)
  await writeFile(playwrightScript, playwrightFixture)
  try {
    for (const scenario of [
      { environment: 'normal', playwright: 'normal', error: null },
      {
        environment: 'normal',
        playwright: 'nonzero',
        error: /Playwright setup failed/,
      },
      {
        environment: 'normal',
        playwright: 'business-nonzero',
        error: /Playwright business failed/,
      },
      { environment: 'normal', playwright: 'malformed', error: /invalid JSON/ },
      {
        environment: 'normal',
        playwright: 'duplicate',
        error: /more than once/,
      },
      {
        environment: 'environment-early',
        playwright: 'hang',
        error: /Local acceptance/,
      },
    ]) {
      const ports = await allocatePorts(3)
      const dataRoot = join(fixtureRoot, `data-${scenario.environment}-${scenario.playwright}`)
      const readySentinel = join(
        fixtureRoot,
        `ready-${scenario.environment}-${scenario.playwright}`,
      )
      const promise = runRealEnvironmentE2E(['--acceptance-env-file=/tmp/acceptance.env'], {
        resultsRoot: join(fixtureRoot, `results-${scenario.environment}-${scenario.playwright}`),
        reportRoot: join(fixtureRoot, `report-${scenario.environment}-${scenario.playwright}`),
        ports,
        environmentCommand: {
          command: process.execPath,
          args: [
            environmentScript,
            dataRoot,
            scenario.environment,
            ports.join(','),
            'false',
            readySentinel,
          ],
          cwd: fixtureRoot,
          env: process.env,
        },
        playwrightCommand: (phase, computerId) => ({
          command: process.execPath,
          args: [playwrightScript, phase, scenario.playwright, readySentinel, computerId ?? ''],
          cwd: fixtureRoot,
          env: process.env,
        }),
      })
      if (scenario.error) await assert.rejects(promise, scenario.error)
      else {
        await promise
        const playwrightLog = await readFile(
          join(
            fixtureRoot,
            `results-${scenario.environment}-${scenario.playwright}`,
            'playwright.log',
          ),
          'utf8',
        )
        assert.equal(playwrightLog.match(/PLAYWRIGHT_PHASE setup/g)?.length, 1)
        assert.match(playwrightLog, /ST5_COMPUTER_CREATED/)
        assert.equal(playwrightLog.match(/PLAYWRIGHT_PHASE business/g)?.length, 1)
        const controlLog = await readFile(
          join(
            fixtureRoot,
            `results-${scenario.environment}-${scenario.playwright}`,
            'control.log',
          ),
          'utf8',
        )
        assert.equal(
          controlLog,
          [
            'PHASE1_START',
            'PHASE1_MARKER {"computerId":"computer-test"}',
            'STDIN_HANDOFF {"computerId":"computer-test"}',
            'FULL_READY {"computerId":"computer-test"}',
            'PHASE2_START {"computerId":"computer-test"}',
            '',
          ].join('\n'),
        )
      }
      await assert.rejects(stat(dataRoot), { code: 'ENOENT' })
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('runner SIGINT and SIGTERM paths synchronously own cleanup and preserve signal exit semantics', async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'st5-runner-signal-'))
  const environmentScript = join(fixtureRoot, 'environment.mjs')
  const playwrightScript = join(fixtureRoot, 'playwright.mjs')
  await writeFile(environmentScript, environmentFixture)
  await writeFile(playwrightScript, playwrightFixture)
  try {
    for (const [signal, exitCode] of [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ]) {
      const ports = await allocatePorts(3)
      const dataRoot = join(fixtureRoot, `data-${signal}`)
      const readySentinel = join(fixtureRoot, `ready-${signal}`)
      const run = runRealEnvironmentE2E(['--acceptance-env-file=/tmp/acceptance.env'], {
        resultsRoot: join(fixtureRoot, `results-${signal}`),
        reportRoot: join(fixtureRoot, `report-${signal}`),
        ports,
        environmentCommand: {
          command: process.execPath,
          args: [environmentScript, dataRoot, 'normal', ports.join(','), 'false', readySentinel],
          cwd: fixtureRoot,
          env: process.env,
        },
        playwrightCommand: (phase, computerId) => ({
          command: process.execPath,
          args: [playwrightScript, phase, 'hang', readySentinel, computerId ?? ''],
          cwd: fixtureRoot,
          env: process.env,
        }),
      })
      setTimeout(() => process.emit(signal, signal), 50)
      await assert.rejects(run, (error) => error.exitCode === exitCode)
      await assert.rejects(stat(dataRoot), { code: 'ENOENT' })
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('runner keep-data preserves only the explicit data directory while still releasing children and ports', async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'st5-runner-keep-'))
  const environmentScript = join(fixtureRoot, 'environment.mjs')
  const playwrightScript = join(fixtureRoot, 'playwright.mjs')
  const dataRoot = join(fixtureRoot, 'kept-data')
  const ports = await allocatePorts(3)
  const readySentinel = join(fixtureRoot, 'ready-keep')
  await writeFile(environmentScript, environmentFixture)
  await writeFile(playwrightScript, playwrightFixture)
  try {
    await runRealEnvironmentE2E(['--keep-data', '--acceptance-env-file=/tmp/acceptance.env'], {
      resultsRoot: join(fixtureRoot, 'results'),
      reportRoot: join(fixtureRoot, 'report'),
      ports,
      environmentCommand: {
        command: process.execPath,
        args: [environmentScript, dataRoot, 'normal', ports.join(','), 'true', readySentinel],
        cwd: fixtureRoot,
        env: process.env,
      },
      playwrightCommand: (phase, computerId) => ({
        command: process.execPath,
        args: [playwrightScript, phase, 'normal', readySentinel, computerId ?? ''],
        cwd: fixtureRoot,
        env: process.env,
      }),
    })
    assert.equal((await stat(dataRoot)).isDirectory(), true)
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})
