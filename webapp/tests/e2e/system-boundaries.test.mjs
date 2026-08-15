import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const webappRoot = fileURLToPath(new URL('../../', import.meta.url))
const repositoryRoot = dirname(webappRoot)

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

test('system acceptance lives in Webapp and crosses module boundaries only through commands or APIs', async () => {
  assert.equal(await exists(join(repositoryRoot, 'package.json')), false)
  assert.equal(await exists(join(repositoryRoot, 'scripts')), false)
  assert.equal(await exists(join(repositoryRoot, 'docs/api-runtime-ledger.md')), false)

  const harnessPath = join(webappRoot, 'tests/e2e/system/local-environment.mjs')
  const source = await readFile(harnessPath, 'utf8')
  for (const forbidden of [
    /from ['"][^'"]*(?:daemon|server)\/src\//,
    /createRequire/,
    /better-sqlite3/,
    /(?:daemon|server)Root, ['"]dist\//,
  ]) {
    assert.doesNotMatch(source, forbidden)
  }
})
