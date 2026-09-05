import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('client uses stdin-only secret actions', async () => {
  const source = await readFile(new URL('./client.mjs', import.meta.url), 'utf8')
  assert.match(source, /for await \(const chunk of process\.stdin\)/)
  assert.doesNotMatch(source, /process\.env\.(?:EMAIL|PASSWORD|TOKEN)/)
  assert.doesNotMatch(source, /typeText|clipboard|pbcopy/)
})

test('runner keeps secrets out of child argv and scans before cleanup', async () => {
  const source = await readFile(new URL('./run.mjs', import.meta.url), 'utf8')
  assert.match(source, /child\.stdin\.end\(secret\)/)
  assert.doesNotMatch(source, /args\.push\(secret\)|env:.*secret/)
  assert.match(source, /const hits = await scanSecrets\(secrets\)/)
  assert.match(source, /removeTools: async \(\) => rm\(toolRoot/)
})
