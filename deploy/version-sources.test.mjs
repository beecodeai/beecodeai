import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { IMAGES } from './images.mjs'

const root = new URL('..', import.meta.url).pathname
const version = readFileSync(
  new URL('./meilisearch-android/version.txt', import.meta.url),
  'utf8',
).trim()

test('Meilisearch image fields derive from version.txt', () => {
  const meilisearch = IMAGES.find((entry) => entry.key === 'meilisearch')
  assert.ok(meilisearch)
  assert.equal(meilisearch.tag, version)
  assert.equal(meilisearch.source, 'docker.io/getmeili/meilisearch:' + version)
  assert.equal(meilisearch.archive, 'meilisearch-' + version + '.docker')
})

test('Android runtime lock keeps the same Meilisearch version', () => {
  const lock = JSON.parse(
    readFileSync(new URL('./android-runtime/packages.lock.json', import.meta.url), 'utf8'),
  )
  assert.equal(lock.meilisearch.version, version)
})

test('runbook does not repeat a concrete Meilisearch version', () => {
  const runbook = readFileSync(new URL('../docs/deployment-runbook.md', import.meta.url), 'utf8')
  assert.doesNotMatch(runbook, /meilisearch-v\d+\.\d+\.\d+\.docker/)
})
