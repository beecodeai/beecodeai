import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import test, { afterEach } from 'node:test'
import { writeFinalReport } from '../verifier/report-writer.mjs'

const reportRoot = resolve('tmp/report-writer')
afterEach(() => rm(reportRoot, { recursive: true, force: true }))

test('atomically writes matching structured and readable final reports', async () => {
  const report = {
    schemaVersion: 1,
    suiteVersion: '1',
    verifierRevision: 'abc123',
    target: { mode: 'local-source', targetId: 'run-1000' },
    status: 'failed',
    runtimeType: 'claude',
    profile: 'quick',
    startedAt: '2026-08-25T00:00:00.000Z',
    endedAt: '2026-08-25T00:01:00.000Z',
    cases: [
      { name: 'kickoff', status: 'passed', durationMs: 1000 },
      { name: 'follow-up-and-tool', status: 'failed', durationMs: 2000, error: 'missing file' },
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
      `- Verifier revision: \`abc123\`\n\n` +
      `| Case | Result | Duration |\n` +
      `|---|---:|---:|\n` +
      `| kickoff | passed | 1.0s |\n` +
      `| follow-up-and-tool | failed — missing file | 2.0s |\n`,
  )
})

test('rejects an incomplete report instead of writing ambiguous output', async () => {
  await assert.rejects(
    writeFinalReport(reportRoot, { schemaVersion: 1, status: 'passed', cases: [] }),
    /report/i,
  )
})

test('redacts provider values embedded in report error text', async () => {
  const report = {
    schemaVersion: 1,
    suiteVersion: '1',
    verifierRevision: 'abc123',
    target: { mode: 'local-source', targetId: 'run-1000' },
    status: 'failed',
    runtimeType: 'claude',
    profile: 'quick',
    startedAt: '2026-08-25T00:00:00.000Z',
    endedAt: '2026-08-25T00:01:00.000Z',
    cases: [
      {
        name: 'kickoff',
        status: 'failed',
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
