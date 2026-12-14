import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { daemonRestartsFor, runLocalCommand, runRuntimeBatch } from '../cli/commands.mjs'

const revision = 'b'.repeat(40)

function fakeReport(runtimeType, { status = 'passed', setupStatus = 'passed', error } = {}) {
  return {
    schemaVersion: 2,
    suiteVersion: '2',
    verifierRevision: revision,
    target: { mode: 'local-source', targetId: 'env-1', runtimeVersion: '1.2.3' },
    status: setupStatus === 'passed' ? status : setupStatus,
    setup: {
      status: setupStatus,
      ...(error === undefined ? {} : { error }),
    },
    summary: {
      passed: status === 'passed' ? 1 : 0,
      failed: status === 'failed' ? 1 : 0,
      unavailable: 0,
      invalid: 0,
      total: 1,
    },
    runtimeType,
    profile: 'quick',
    startedAt: '2026-12-14T00:00:00.000Z',
    endedAt: '2026-12-14T00:00:01.000Z',
    excludedScenarios: [],
    cases: [],
  }
}

function fakeEnvironment(reportRoot) {
  return {
    environmentId: 'env-1',
    network: { serverUrl: 'http://127.0.0.1:1' },
    reportRoot,
    fixtureRepoRoot: join(reportRoot, 'fixture'),
    computerId: 7,
    humanToken: 'human-token',
    root: join(reportRoot, 'environment'),
    unexpectedExit: new Promise(() => {}),
    cleanup: async () => {},
  }
}

test('runs every runtime in one environment and writes one report dir per runtime', async () => {
  const root = await mkdtemp(join(tmpdir(), 'run-local-batch-'))
  try {
    const environment = fakeEnvironment(root)
    const started = []
    const batchRoot = join(root, 'runs', 'batch-1')
    const { suite } = await runRuntimeBatch({
      runtimeTypes: ['claude', 'codex'],
      profile: 'quick',
      envFile: '/provider.env',
      environment,
      batchRoot,
      revision,
      client: {},
      loadProvider: async () => ({ env: {} }),
      runSuite: async ({ runtimeType, reportRoot }) => {
        started.push(runtimeType)
        return {
          report: fakeReport(runtimeType),
          paths: { json: join(reportRoot, 'report.json'), markdown: join(reportRoot, 'report.md') },
        }
      },
    })
    assert.deepEqual(started, ['claude', 'codex'])
    assert.equal(suite.status, 'passed')
    assert.equal(suite.batchId, 'batch-1')
    assert.equal(suite.runtimes.length, 2)
    assert.deepEqual(
      suite.runtimes.map((entry) => entry.reportJsonPath),
      [join(batchRoot, 'claude', 'report.json'), join(batchRoot, 'codex', 'report.json')],
    )
    assert.equal(suite.runtimes[1].testedVersion, '1.2.3')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('stops the batch after a setup failure and marks the rest unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'run-local-batch-'))
  try {
    const calls = []
    const { suite } = await runRuntimeBatch({
      runtimeTypes: ['claude', 'codex', 'codebuddy'],
      profile: 'quick',
      envFile: '/provider.env',
      environment: fakeEnvironment(root),
      batchRoot: join(root, 'runs', 'batch-2'),
      revision,
      client: {},
      loadProvider: async () => ({ env: {} }),
      runSuite: async ({ runtimeType, reportRoot }) => {
        calls.push(runtimeType)
        return {
          report: fakeReport(runtimeType, {
            setupStatus: 'unavailable',
            error: 'Daemon is unreachable',
          }),
          paths: { json: join(reportRoot, 'report.json'), markdown: join(reportRoot, 'report.md') },
        }
      },
    })
    assert.deepEqual(calls, ['claude'])
    assert.equal(suite.status, 'unavailable')
    assert.deepEqual(
      suite.runtimes.map((entry) => [entry.runtimeType, entry.status, entry.aborted]),
      [
        ['claude', 'unavailable', false],
        ['codex', 'unavailable', true],
        ['codebuddy', 'unavailable', true],
      ],
    )
    assert.match(suite.runtimes[1].setup.error, /claude setup=unavailable/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('marks the running and remaining runtimes unavailable when the environment exits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'run-local-batch-'))
  try {
    let rejectExit
    const environment = fakeEnvironment(root)
    environment.unexpectedExit = new Promise((_, reject) => {
      rejectExit = reject
    })
    const calls = []
    const { suite } = await runRuntimeBatch({
      runtimeTypes: ['claude', 'codex'],
      profile: 'quick',
      envFile: '/provider.env',
      environment,
      batchRoot: join(root, 'runs', 'batch-3'),
      revision,
      client: {},
      loadProvider: async () => ({ env: {} }),
      runSuite: async ({ runtimeType }) => {
        calls.push(runtimeType)
        rejectExit(new Error('Daemon exited unexpectedly (1)'))
        return new Promise(() => {})
      },
    })
    assert.deepEqual(calls, ['claude'])
    assert.equal(suite.environmentFailed, true)
    assert.equal(suite.status, 'unavailable')
    assert.deepEqual(
      suite.runtimes.map((entry) => entry.status),
      ['unavailable', 'unavailable'],
    )
    assert.equal(suite.runtimes[1].aborted, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('keeps one engine failure in the batch and still runs the next engine', async () => {
  const root = await mkdtemp(join(tmpdir(), 'run-local-batch-'))
  try {
    const calls = []
    const { suite } = await runRuntimeBatch({
      runtimeTypes: ['claude', 'codex'],
      profile: 'quick',
      envFile: '/provider.env',
      environment: fakeEnvironment(root),
      batchRoot: join(root, 'runs', 'batch-4'),
      revision,
      client: {},
      loadProvider: async () => ({ env: {} }),
      runSuite: async ({ runtimeType, reportRoot }) => {
        calls.push(runtimeType)
        return {
          report:
            runtimeType === 'claude'
              ? fakeReport(runtimeType, { status: 'failed' })
              : fakeReport(runtimeType),
          paths: { json: join(reportRoot, 'report.json'), markdown: join(reportRoot, 'report.md') },
        }
      },
    })
    assert.deepEqual(calls, ['claude', 'codex'])
    assert.equal(suite.status, 'failed')
    assert.equal(suite.runtimes[1].status, 'passed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('runLocalCommand starts one environment, writes suite.md and preserves data on failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'run-local-batch-'))
  try {
    const environment = fakeEnvironment(root)
    const cleanups = []
    environment.cleanup = async (options) => cleanups.push(options ?? {})
    const starts = []
    const logs = []
    const originalLog = console.log
    const originalError = console.error
    console.log = (line) => logs.push(line)
    console.error = () => {}
    try {
      const result = await runLocalCommand(
        {
          runtimeTypes: ['claude'],
          profile: 'quick',
          envFile: '/provider.env',
          environmentArgs: [],
        },
        {
          resolveRevision: async () => revision,
          startEnvironment: async (_args, options) => {
            starts.push(options)
            return environment
          },
          loadProvider: async () => ({ env: {} }),
          Client: class {
            constructor(fields) {
              this.fields = fields
            }
          },
          runSuite: async ({ runtimeType, reportRoot }) => ({
            report: fakeReport(runtimeType, { status: 'failed' }),
            paths: { json: join(reportRoot, 'report.json'), markdown: join(reportRoot, 'report.md') },
          }),
        },
      )
      assert.equal(starts.length, 1)
      assert.equal(starts[0].maxDaemonRestarts, 4)
      assert.equal(result.suite.status, 'failed')
      assert.match(result.paths.markdown, /runs[\\/]batch-.*[\\/]suite\.md$/)
      assert.deepEqual(JSON.parse(await readFile(result.paths.json, 'utf8')).runtimes.length, 1)
      assert.deepEqual(cleanups, [{ keepData: true }])
      assert.ok(logs.some((line) => line.includes('claude: failed')))
    } finally {
      console.log = originalLog
      console.error = originalError
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('cleans the environment without keeping data when the whole batch passes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'run-local-batch-'))
  try {
    const environment = fakeEnvironment(root)
    const cleanups = []
    environment.cleanup = async (options) => cleanups.push(options ?? {})
    const originalLog = console.log
    console.log = () => {}
    try {
      const result = await runLocalCommand(
        {
          runtimeTypes: ['claude', 'codex'],
          profile: 'full',
          envFile: '/provider.env',
          environmentArgs: [],
        },
        {
          resolveRevision: async () => revision,
          startEnvironment: async () => environment,
          loadProvider: async () => ({ env: {} }),
          Client: class {},
          runSuite: async ({ runtimeType, reportRoot }) => ({
            report: fakeReport(runtimeType),
            paths: { json: join(reportRoot, 'report.json'), markdown: join(reportRoot, 'report.md') },
          }),
        },
      )
      assert.equal(result.suite.status, 'passed')
      assert.deepEqual(cleanups, [{}])
    } finally {
      console.log = originalLog
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('scales the daemon restart budget with the batch size for the full profile', () => {
  assert.equal(daemonRestartsFor(1, 'quick'), 4)
  assert.equal(daemonRestartsFor(10, 'quick'), 4)
  assert.equal(daemonRestartsFor(1, 'full'), 4)
  assert.equal(daemonRestartsFor(3, 'full'), 10)
})
