import assert from 'node:assert/strict'
import { access, readdir, readFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const webappRoot = fileURLToPath(new URL('../../', import.meta.url))
const repositoryRoot = dirname(webappRoot)
const moduleNames = new Set(['daemon', 'server', 'webapp'])
const sourceExtensions = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.tsx'])
const ignoredDirectories = new Set([
  '.git',
  'android',
  'coverage',
  'dist',
  'node_modules',
  'playwright-report',
  'test-results',
])

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function sourceFiles(root) {
  const files = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignoredDirectories.has(entry.name))
        files.push(...(await sourceFiles(join(root, entry.name))))
    } else if (entry.isFile() && sourceExtensions.has(extname(entry.name))) {
      files.push(join(root, entry.name))
    }
  }
  return files
}

async function crossModuleImports() {
  const violations = []
  for (const sourceModule of moduleNames) {
    const moduleRoot = join(repositoryRoot, sourceModule)
    for (const file of await sourceFiles(moduleRoot)) {
      const source = await readFile(file, 'utf8')
      const imports = source.matchAll(
        /\b(?:from\s+|import\s*(?:\(\s*)?|require\s*\(\s*)['"]([^'"]+)['"]/g,
      )
      for (const match of imports) {
        const specifier = match[1]
        if (!specifier) continue
        const targetModule = specifier.startsWith('.')
          ? relative(repositoryRoot, resolve(dirname(file), specifier)).split(sep)[0]
          : specifier.split('/')[0]
        if (moduleNames.has(targetModule) && targetModule !== sourceModule) {
          violations.push(`${relative(repositoryRoot, file)} -> ${specifier}`)
        }
      }
    }
  }
  return violations.sort()
}

test('Webapp delegates the runtime test environment to deploy acceptance', async () => {
  assert.equal(await exists(join(repositoryRoot, 'package.json')), false)
  assert.equal(await exists(join(repositoryRoot, 'scripts')), false)
  assert.equal(await exists(join(repositoryRoot, 'docs/api-runtime-ledger.md')), false)

  const harnessPath = join(webappRoot, 'tests/e2e/system/local-environment.mjs')
  const source = await readFile(harnessPath, 'utf8')
  assert.match(source, /deploy\/acceptance\/environment/)
  for (const forbidden of [
    /from ['"][^'"]*(?:daemon|server)\/src\//,
    /createRequire/,
    /better-sqlite3/,
    /(?:daemon|server)Root, ['"]dist\//,
  ]) {
    assert.doesNotMatch(source, forbidden)
  }
})

test('top-level modules have no JavaScript or TypeScript imports across network boundaries', async () => {
  assert.deepEqual(await crossModuleImports(), [])
})
