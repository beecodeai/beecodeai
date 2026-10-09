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
  parseNetworkMarker,
  parseRunnerArguments,
  runRealEnvironmentE2E,
  stopOwnedChild,
} from './run-real-environment-e2e.mjs'

test('parseRunnerArguments requires one absolute acceptance env file', () => {
  assert.deepEqual(parseRunnerArguments(['--acceptance-env-file=/tmp/acceptance.env']), {
    acceptanceEnvFile: '/tmp/acceptance.env',
    businessSpec: undefined,
    keepData: false,
  })
  assert.deepEqual(
    parseRunnerArguments(['--keep-data', '--acceptance-env-file=/tmp/acceptance.env']),
    { acceptanceEnvFile: '/tmp/acceptance.env', businessSpec: undefined, keepData: true },
  )
  assert.deepEqual(
    parseRunnerArguments([
      '--acceptance-env-file=/tmp/acceptance.env',
      '--business-spec=tests/e2e/real/07-session-status-lifecycle.spec.ts',
    ]),
    {
      acceptanceEnvFile: '/tmp/acceptance.env',
      businessSpec: 'tests/e2e/real/07-session-status-lifecycle.spec.ts',
      keepData: false,
    },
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
  assert.deepEqual(parseComputerCreatedMarker('ST5_COMPUTER_CREATED {"computerId":123}'), {
    computerId: 123,
  })
  assert.throws(() => parseComputerCreatedMarker('ST5_COMPUTER_CREATED nope'), /invalid JSON/)
  assert.throws(
    () => parseComputerCreatedMarker('ST5_COMPUTER_CREATED {"computerId":0}'),
    /invalid computerId/,
  )
  assert.throws(
    () => parseComputerCreatedMarker('ST5_COMPUTER_CREATED {"computerId":123,"extra":true}'),
    /unexpected fields/,
  )
})

test('parseNetworkMarker validates the shared random network frame', () => {
  const frame =
    'LOCAL_ACCEPTANCE_NETWORK ' +
    JSON.stringify({
      serverUrl: 'http://127.0.0.1:21001',
      daemonUrl: 'http://127.0.0.1:21002',
      webappUrl: 'http://127.0.0.1:21003',
      serverPort: 21001,
      daemonPort: 21002,
      webappPort: 21003,
      dataRoot: '/tmp/acceptance',
      databaseName: 'beecodeai_test_racceptance',
    })
  assert.deepEqual(parseNetworkMarker(frame, 'LOCAL_ACCEPTANCE_NETWORK '), {
    serverUrl: 'http://127.0.0.1:21001',
    daemonUrl: 'http://127.0.0.1:21002',
    webappUrl: 'http://127.0.0.1:21003',
    serverPort: 21001,
    daemonPort: 21002,
    webappPort: 21003,
    dataRoot: '/tmp/acceptance',
    databaseName: 'beecodeai_test_racceptance',
  })
  assert.equal(parseNetworkMarker('ordinary output', 'LOCAL_ACCEPTANCE_NETWORK '), null)
  assert.throws(
    () => parseNetworkMarker('LOCAL_ACCEPTANCE_NETWORK nope', 'LOCAL_ACCEPTANCE_NETWORK '),
    /invalid JSON/,
  )
  assert.throws(
    () =>
      parseNetworkMarker(
        frame.replace('"serverPort":21001', '"serverPort":0'),
        'LOCAL_ACCEPTANCE_NETWORK ',
      ),
    /invalid serverPort/,
  )
  for (const [field, value, error] of [
    ['serverUrl', 'not-a-url', /invalid serverUrl/],
    ['serverUrl', 'http://127.0.0.1:21002', /serverUrl port/],
    ['daemonUrl', 'http://127.0.0.1:21001', /daemonUrl port/],
    ['webappUrl', 'http://127.0.0.1:21001', /webappUrl port/],
  ]) {
    const marker = JSON.parse(frame.slice('LOCAL_ACCEPTANCE_NETWORK '.length))
    marker[field] = value
    assert.throws(
      () =>
        parseNetworkMarker(
          `LOCAL_ACCEPTANCE_NETWORK ${JSON.stringify(marker)}`,
          'LOCAL_ACCEPTANCE_NETWORK ',
        ),
      error,
    )
  }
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
const reportedRoot = mode === 'data-mismatch' ? root + '-wrong' : root
console.log('Data:    ' + reportedRoot + (keep === 'true' ? ' (kept on stop)' : ' (removed on stop)'))
const network = { serverUrl: 'http://127.0.0.1:' + ports[0], daemonUrl: 'http://127.0.0.1:' + ports[1], webappUrl: 'http://127.0.0.1:' + ports[2], serverPort: ports[0], daemonPort: ports[1], webappPort: ports[2], dataRoot: root, databaseName: 'beecodeai_test_racceptance' }
if (mode === 'network-malformed') console.log('LOCAL_ACCEPTANCE_NETWORK nope')
else if (mode !== 'network-missing' && mode !== 'ready-first') console.log('LOCAL_ACCEPTANCE_NETWORK ' + JSON.stringify(network))
if (mode === 'network-duplicate') console.log('LOCAL_ACCEPTANCE_NETWORK ' + JSON.stringify(network))
if (mode === 'ready-first') console.log('LOCAL_ACCEPTANCE_READY ' + JSON.stringify(network))
console.log('Local acceptance web setup is ready')
if (mode === 'network-missing' || mode === 'network-malformed' || mode === 'ready-first') setTimeout(() => void cleanup(3), 25)
process.stdin.setEncoding('utf8')
let input = ''
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  if (input !== '17\\n') {
    void cleanup(4)
    return
  }
  setTimeout(async () => {
    // environment-early：等 phase1 的 ST5 交接后立刻退出，保证「setup 已启动」可复现，
    // 不依赖 25ms 计时与进程启动速度赛跑。
    if (mode === 'environment-early') {
      await cleanup(3)
      return
    }
    await writeFile(readySentinel, 'ready')
    console.log('Local acceptance environment is ready')
    if (mode === 'ready-missing') {
      await cleanup(3)
      return
    }
    if (mode === 'ready-malformed') console.log('LOCAL_ACCEPTANCE_READY nope')
    else {
      const readyNetwork = mode === 'ready-mismatch' ? { ...network, serverPort: network.serverPort + 1 } : network
      console.log('LOCAL_ACCEPTANCE_READY ' + JSON.stringify(readyNetwork))
      if (mode === 'ready-duplicate') console.log('LOCAL_ACCEPTANCE_READY ' + JSON.stringify(readyNetwork))
    }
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
    console.log('ST5_COMPUTER_CREATED {"computerId":17}')
    if (mode !== 'hang') setTimeout(() => process.exit(mode === 'nonzero' ? 2 : 0), 20)
  } else if (mode === 'malformed') {
    console.log('ST5_COMPUTER_CREATED nope')
  } else if (mode === 'duplicate') {
    console.log('ST5_COMPUTER_CREATED {"computerId":17}')
    console.log('ST5_COMPUTER_CREATED {"computerId":17}')
  }
} else if (phase === 'business') {
  if (expectedComputerId !== '17') process.exit(6)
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
        phases: ['setup'],
      },
      {
        environment: 'normal',
        playwright: 'business-nonzero',
        error: /Playwright business failed/,
      },
      { environment: 'normal', playwright: 'malformed', error: /invalid JSON/, phases: ['setup'] },
      {
        environment: 'normal',
        playwright: 'duplicate',
        error: /more than once/,
        phases: ['setup'],
      },
      {
        environment: 'data-mismatch',
        playwright: 'hang',
        error: /Data root does not match/,
        phases: [],
      },
      { environment: 'network-missing', playwright: 'hang', error: /Local acceptance/, phases: [] },
      { environment: 'network-malformed', playwright: 'hang', error: /invalid JSON/, phases: [] },
      { environment: 'network-duplicate', playwright: 'hang', error: /more than once/, phases: [] },
      {
        environment: 'ready-first',
        playwright: 'hang',
        error: /before network marker/,
        phases: [],
      },
      {
        environment: 'ready-missing',
        playwright: 'normal',
        error: /Local acceptance/,
        phases: ['setup'],
      },
      {
        environment: 'ready-malformed',
        playwright: 'normal',
        error: /invalid JSON/,
        phases: ['setup'],
      },
      {
        environment: 'ready-duplicate',
        playwright: 'normal',
        error: /more than once/,
        phases: ['setup'],
      },
      {
        environment: 'ready-mismatch',
        playwright: 'normal',
        error: /serverUrl port/,
        phases: ['setup'],
      },
      {
        environment: 'environment-early',
        playwright: 'hang',
        error: /Local acceptance/,
        phases: ['setup'],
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
      else await promise
      const playwrightLog = await readFile(
        join(
          fixtureRoot,
          `results-${scenario.environment}-${scenario.playwright}`,
          'playwright.log',
        ),
        'utf8',
      )
      const phases = [...playwrightLog.matchAll(/PLAYWRIGHT_PHASE (setup|business)/g)].map(
        (match) => match[1],
      )
      assert.deepEqual(phases, scenario.phases ?? ['setup', 'business'])
      if (!scenario.error) {
        assert.match(playwrightLog, /ST5_COMPUTER_CREATED/)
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
            'PHASE1_MARKER {"computerId":17}',
            'STDIN_HANDOFF {"computerId":17}',
            'FULL_READY {"computerId":17}',
            'PHASE2_START {"computerId":17}',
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
