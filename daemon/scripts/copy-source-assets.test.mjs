import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const daemonRoot = fileURLToPath(new URL('..', import.meta.url))

test('production build copies every prompt template used by native ESM', () => {
  for (const asset of ['system-prompt.md', 'first-prompt.md', 'memory-maintenance.md']) {
    const source = readFileSync(resolve(daemonRoot, 'src/services', asset))
    const built = readFileSync(resolve(daemonRoot, 'dist/services', asset))
    assert.deepEqual(built, source)
  }
})
