import assert from 'node:assert/strict'
import test from 'node:test'
import {
  compareTestRuns,
  normalizeVitestRun,
  resolvePhasesFromPackage,
  splitScriptChain,
} from './test-metrics.mjs'

test('splitScriptChain drops empty segments and trims', () => {
  assert.deepEqual(splitScriptChain('a && b&&  && c '), ['a', 'b', 'c'])
  assert.deepEqual(splitScriptChain(''), [])
})

test('resolvePhasesFromPackage names npm/bun script segments after the script', () => {
  const phases = resolvePhasesFromPackage({
    module: 'webapp',
    cwd: '/repo/webapp',
    packageJson: {
      scripts: {
        check: 'npm run check:static && npm test && node scripts/custom.mjs',
      },
    },
  })
  assert.deepEqual(
    phases.map((phase) => phase.name),
    ['check:static', 'test', 'node scripts/custom.mjs'],
  )
  assert.deepEqual(
    phases.map((phase) => phase.command),
    ['npm run check:static', 'npm test', 'node scripts/custom.mjs'],
  )
})

test('resolvePhasesFromPackage rejects a package without check', () => {
  assert.throws(
    () => resolvePhasesFromPackage({ module: 'x', cwd: '/repo/x', packageJson: { scripts: {} } }),
    /no scripts\.check/,
  )
})

test('normalizeVitestRun keeps suite, status, duration and failure first line', () => {
  const json = {
    testResults: [
      {
        name: '/repo/webapp/tests/unit/pages/home.test.tsx',
        status: 'failed',
        startTime: 1000,
        endTime: 1600.5,
        assertionResults: [
          {
            ancestorTitles: ['Home', 'counts'],
            title: 'shows memory count',
            status: 'failed',
            duration: 12.5,
            failureMessages: ['AssertionError: expected 0\n    at file:1:1'],
          },
          {
            ancestorTitles: ['Home'],
            title: 'renders',
            status: 'passed',
            duration: 3,
            failureMessages: [],
          },
        ],
      },
    ],
  }
  const { tests, files } = normalizeVitestRun({
    rawFiles: [{ layer: 'unit', json }],
    module: 'webapp',
    runId: 'run-1',
    sha: 'abc1234',
    dirty: false,
    repoRoot: '/repo',
  })
  assert.equal(tests.length, 2)
  assert.deepEqual(tests[0], {
    runId: 'run-1',
    sha: 'abc1234',
    dirty: false,
    module: 'webapp',
    layer: 'unit',
    file: 'tests/unit/pages/home.test.tsx',
    area: 'pages',
    suite: 'Home > counts',
    name: 'shows memory count',
    fullName: 'Home > counts > shows memory count',
    status: 'failed',
    durationMs: 12.5,
    failure: 'AssertionError: expected 0',
  })
  assert.equal(files.length, 1)
  assert.deepEqual(files[0], {
    runId: 'run-1',
    module: 'webapp',
    layer: 'unit',
    file: 'tests/unit/pages/home.test.tsx',
    status: 'failed',
    cases: 2,
    durationMs: 600.5,
    testDurationMs: 15.5,
  })
})

test('normalizeVitestRun puts root-level server tests in (root)', () => {
  const json = {
    testResults: [
      {
        name: '/repo/server/tests/computer-reachability.test.ts',
        status: 'passed',
        startTime: 0,
        endTime: 1,
        assertionResults: [
          { ancestorTitles: [], title: 'works', status: 'passed', duration: 0.1, failureMessages: [] },
        ],
      },
    ],
  }
  const { tests } = normalizeVitestRun({
    rawFiles: [{ layer: 'unit', json }],
    module: 'server',
    runId: 'run',
    sha: 'sha',
    dirty: false,
    repoRoot: '/repo',
  })
  assert.equal(tests[0].area, '(root)')
  assert.equal(tests[0].fullName, 'works')
})

test('compareTestRuns finds flips, new failures, fixes and duration changes', () => {
  const baseline = [
    { module: 'server', layer: 'unit', file: 'a.test.ts', fullName: 'A > slow', status: 'passed', durationMs: 1000 },
    { module: 'server', layer: 'unit', file: 'a.test.ts', fullName: 'A > flaky', status: 'failed', durationMs: 100 },
    { module: 'server', layer: 'unit', file: 'a.test.ts', fullName: 'A > fixed', status: 'failed', durationMs: 100 },
    { module: 'server', layer: 'unit', file: 'a.test.ts', fullName: 'A > stable', status: 'passed', durationMs: 100 },
  ]
  const current = [
    { module: 'server', layer: 'unit', file: 'a.test.ts', fullName: 'A > slow', status: 'passed', durationMs: 1500 },
    { module: 'server', layer: 'unit', file: 'a.test.ts', fullName: 'A > flaky', status: 'passed', durationMs: 100 },
    { module: 'server', layer: 'unit', file: 'a.test.ts', fullName: 'A > fixed', status: 'passed', durationMs: 100 },
    { module: 'server', layer: 'unit', file: 'a.test.ts', fullName: 'A > stable', status: 'passed', durationMs: 100 },
    { module: 'server', layer: 'unit', file: 'b.test.ts', fullName: 'B > new fail', status: 'failed', durationMs: 50 },
  ]
  const result = compareTestRuns(baseline, current)
  assert.equal(result.flips.length, 2)
  assert.equal(result.newFailures.length, 1)
  assert.equal(result.fixed.length, 2)
  assert.equal(result.slower.length, 1)
  assert.equal(result.slower[0].test.fullName, 'A > slow')
  assert.equal(result.faster.length, 0)
})
