import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  aggregateSuiteStatus,
  renderSuiteMarkdown,
  suiteExitCode,
  writeSuiteReport,
} from '../verifier/suite-report.mjs'

function entry(overrides = {}) {
  return {
    runtimeType: 'claude',
    status: 'passed',
    setup: { status: 'passed' },
    durationMs: 1000,
    aborted: false,
    ...overrides,
  }
}

function suite(overrides = {}) {
  return {
    schemaVersion: 1,
    batchId: 'batch-1',
    verifierRevision: 'a'.repeat(40),
    profile: 'quick',
    status: 'passed',
    environmentFailed: false,
    startedAt: '2026-12-14T00:00:00.000Z',
    endedAt: '2026-12-14T00:01:00.000Z',
    durationMs: 60_000,
    runtimes: [entry()],
    ...overrides,
  }
}

test('aggregates the worst status with invalid above unavailable above failed', () => {
  assert.equal(aggregateSuiteStatus(['passed', 'passed']), 'passed')
  assert.equal(aggregateSuiteStatus(['passed', 'failed', 'passed']), 'failed')
  assert.equal(aggregateSuiteStatus(['failed', 'unavailable']), 'unavailable')
  assert.equal(aggregateSuiteStatus(['unavailable', 'invalid', 'failed']), 'invalid')
})

test('maps suite status to the CLI exit code contract', () => {
  assert.equal(suiteExitCode('passed'), 0)
  assert.equal(suiteExitCode('failed'), 1)
  assert.equal(suiteExitCode('unavailable'), 3)
  assert.equal(suiteExitCode('invalid'), 3)
})

test('rejects a suite whose status does not match its entries', async () => {
  await assert.rejects(
    writeSuiteReport('/tmp', suite({ status: 'passed', runtimes: [entry({ status: 'failed' })] }), {}),
    /status does not match its entries/,
  )
})

test('renders one row per runtime with its own report path', () => {
  const markdown = renderSuiteMarkdown(
    suite({
      status: 'unavailable',
      environmentFailed: true,
      runtimes: [
        entry({ runtimeType: 'claude', durationMs: 38_000, reportMarkdownPath: '/r/claude/report.md' }),
        entry({
          runtimeType: 'codex',
          status: 'unavailable',
          setup: { status: 'unavailable', error: 'Daemon is unreachable' },
          aborted: true,
          durationMs: 0,
        }),
      ],
    }),
  )
  assert.match(markdown, /\| claude \| passed \| passed \| 38\.0s \|/)
  assert.match(markdown, /\| codex \| unavailable \| unavailable — Daemon is unreachable \| 0\.0s \|/)
  assert.match(markdown, /Environment: \*\*exited unexpectedly\*\*/)
})

test('writes suite.json and suite.md next to each other', async () => {
  const root = await mkdtemp(join(tmpdir(), 'suite-report-'))
  try {
    const paths = await writeSuiteReport(root, suite({ runtimes: [entry()] }), {})
    assert.equal(paths.json, join(root, 'suite.json'))
    assert.equal(paths.markdown, join(root, 'suite.md'))
    const json = JSON.parse(await readFile(paths.json, 'utf8'))
    assert.equal(json.runtimes[0].runtimeType, 'claude')
    assert.match(await readFile(paths.markdown, 'utf8'), /L2 批量报告/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
