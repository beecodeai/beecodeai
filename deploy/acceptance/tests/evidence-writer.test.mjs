import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import test, { afterEach } from 'node:test'
import { writeCaseEvidence } from '../verifier/evidence-writer.mjs'

const reportRoot = resolve('tmp/evidence-writer')
afterEach(() => rm(reportRoot, { recursive: true, force: true }))

test('atomically writes case evidence and redacts credential configuration', async () => {
  const path = await writeCaseEvidence(
    reportRoot,
    'kickoff',
    {
      schemaVersion: 1,
      status: 'failed',
      error: 'request to https://provider.invalid/private-model failed with secret-token',
      facts: {
        apiKey: 'secret',
        baseUrl: 'https://provider.invalid',
        model: 'private-model',
        marker: 'KICKOFF 4321',
      },
    },
    { sensitiveValues: ['secret-token', 'https://provider.invalid', 'private-model'] },
  )
  const value = JSON.parse(await readFile(path, 'utf8'))

  assert.equal(value.facts.apiKey, '[REDACTED]')
  assert.equal(value.facts.baseUrl, '[REDACTED]')
  assert.equal(value.facts.model, '[REDACTED]')
  assert.equal(value.facts.marker, 'KICKOFF 4321')
  assert.equal(value.error, 'request to [REDACTED]/[REDACTED] failed with [REDACTED]')
  await assert.rejects(readFile(`${path}.tmp`, 'utf8'), /ENOENT/)
})
