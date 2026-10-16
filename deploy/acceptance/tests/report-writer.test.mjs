import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import test, { afterEach } from 'node:test'
import { writeFinalReport } from '../verifier/report-writer.mjs'

const reportRoot = resolve('tmp/report-writer')
afterEach(() => rm(reportRoot, { recursive: true, force: true }))

test('atomically writes matching structured and readable final reports', async () => {
  const report = {
    schemaVersion: 2,
    suiteVersion: '2',
    verifierRevision: 'abc123',
    target: { mode: 'local-source', targetId: 'run-1000' },
    status: 'failed',
    setup: { status: 'passed' },
    summary: { passed: 1, failed: 1, unavailable: 0, invalid: 0, total: 2 },
    runtimeType: 'claude',
    profile: 'quick',
    startedAt: '2026-08-25T00:00:00.000Z',
    endedAt: '2026-08-25T00:01:00.000Z',
    cases: [
      {
        name: 'kickoff',
        status: 'passed',
        promptSubmitted: true,
        runtimeControlEntered: true,
        durationMs: 1000,
      },
      {
        name: 'follow-up-and-tool',
        status: 'failed',
        promptSubmitted: true,
        runtimeControlEntered: false,
        durationMs: 2000,
        error: 'missing file',
      },
    ],
  }

  const paths = await writeFinalReport(reportRoot, report)
  assert.deepEqual(JSON.parse(await readFile(paths.json, 'utf8')), report)
  assert.equal(
    await readFile(paths.markdown, 'utf8'),
    `# BeeCodeAI Runtime Standard Test\n\n` +
      `- Result: **FAILED**\n` +
      `- Runtime: \`claude\`\n` +
      `- Profile: \`quick\`\n` +
      `- Target: \`run-1000\` (local-source)\n` +
      `- Verifier revision: \`abc123\`\n` +
      `- Setup: **PASSED**\n` +
      `- Summary: 1 passed, 1 failed, 0 unavailable, 0 invalid\n\n` +
      `| Case | Result | Prompt submitted | Runtime control entered | Duration |\n` +
      `|---|---:|---:|---:|---:|\n` +
      `| kickoff | passed | yes | yes | 1.0s |\n` +
      `| follow-up-and-tool | failed — missing file | yes | no | 2.0s |\n`,
  )
})

test('rejects an incomplete report instead of writing ambiguous output', async () => {
  await assert.rejects(
    writeFinalReport(reportRoot, {
      schemaVersion: 2,
      status: 'passed',
      cases: [],
    }),
    /report/i,
  )
})

test('rejects summary counts that do not match the case results', async () => {
  await assert.rejects(
    writeFinalReport(reportRoot, {
      schemaVersion: 2,
      suiteVersion: '2',
      verifierRevision: 'abc123',
      target: { mode: 'local-source', targetId: 'run-1000' },
      status: 'failed',
      setup: { status: 'passed' },
      summary: { passed: 1, failed: 0, unavailable: 0, invalid: 0, total: 1 },
      runtimeType: 'claude',
      profile: 'quick',
      startedAt: '2026-08-25T00:00:00.000Z',
      endedAt: '2026-08-25T00:01:00.000Z',
      cases: [
        {
          name: 'kickoff',
          status: 'failed',
          promptSubmitted: true,
          runtimeControlEntered: false,
          durationMs: 1000,
          error: 'startup failed',
        },
      ],
    }),
    /summary/i,
  )
})

test('redacts provider values embedded in report error text', async () => {
  const report = {
    schemaVersion: 2,
    suiteVersion: '2',
    verifierRevision: 'abc123',
    target: { mode: 'local-source', targetId: 'run-1000' },
    status: 'failed',
    setup: { status: 'passed' },
    summary: { passed: 0, failed: 1, unavailable: 0, invalid: 0, total: 1 },
    runtimeType: 'claude',
    profile: 'quick',
    startedAt: '2026-08-25T00:00:00.000Z',
    endedAt: '2026-08-25T00:01:00.000Z',
    cases: [
      {
        name: 'kickoff',
        status: 'failed',
        promptSubmitted: true,
        runtimeControlEntered: true,
        durationMs: 1000,
        error: 'https://provider.invalid returned private-model',
      },
    ],
  }

  const paths = await writeFinalReport(reportRoot, report, {
    sensitiveValues: ['https://provider.invalid', 'private-model'],
  })
  assert.doesNotMatch(await readFile(paths.json, 'utf8'), /provider\.invalid|private-model/)
  assert.doesNotMatch(await readFile(paths.markdown, 'utf8'), /provider\.invalid|private-model/)
})

function validReport(overrides = {}) {
  return {
    schemaVersion: 2,
    suiteVersion: '2',
    verifierRevision: 'abc123',
    target: { mode: 'formal-target', targetId: 'run-1000' },
    status: 'passed',
    setup: { status: 'passed' },
    summary: { passed: 0, failed: 0, unavailable: 0, invalid: 0, total: 0 },
    runtimeType: 'claude',
    profile: 'full',
    startedAt: '2026-08-25T00:00:00.000Z',
    endedAt: '2026-08-25T00:01:00.000Z',
    cases: [],
    ...overrides,
  }
}

test('renders excluded scenarios in the readable report', async () => {
  const paths = await writeFinalReport(
    reportRoot,
    validReport({
      excludedScenarios: [
        { name: 'interrupt-during-tool', reason: 'process channel unavailable' },
      ],
    }),
  )
  assert.match(
    await readFile(paths.markdown, 'utf8'),
    /- Excluded: interrupt-during-tool \(process channel unavailable\)/u,
  )
})

test('rejects an invalid excluded scenario', async () => {
  await assert.rejects(
    writeFinalReport(reportRoot, validReport({ excludedScenarios: [{ name: 'x' }] })),
    /excluded scenario/u,
  )
})
