import assert from 'node:assert/strict'
import { access, readdir, readFile } from 'node:fs/promises'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * 顶层模块边界（口径）：
 * - `daemon` / `server` / `webapp` / `deploy` 是仅有的四个顶层代码模块，彼此严格禁止 import
 *   （源码、测试、构建脚本都算）；跨模块只走子进程 / CLI、HTTP/WS 或进程间文件（env / marker / JSON）。
 * - 仓库根顶层只允许这四个目录包含源码；出现第五个共享代码目录会被这里的断言拦住。
 * - 测试数据随属主模块存放，跨模块只按文件路径读取（不是 import）。
 */
const webappRoot = fileURLToPath(new URL('../../', import.meta.url))
const repositoryRoot = dirname(webappRoot)
const moduleNames = new Set(['daemon', 'server', 'webapp', 'deploy'])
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
// 顶层目录盘点时额外忽略无源码或非仓库产物目录；docs/ 只有 md 与图片，本来就不含源码。
// poc/ 是自包含的安卓原型（任务 45619）：不参与构建、不被任何模块 import，因此不构成模块耦合；
// 它是原型目录而不是第五个产品模块，转成产品代码时必须迁进所属模块或删除。
const ignoredTopLevelDirectories = new Set([...ignoredDirectories, '.husky', 'poc', 'tmp'])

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

async function topLevelSourceDirectories() {
  const directories = []
  for (const entry of await readdir(repositoryRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || ignoredTopLevelDirectories.has(entry.name)) continue
    if ((await sourceFiles(join(repositoryRoot, entry.name))).length > 0)
      directories.push(entry.name)
  }
  return directories.sort()
}

test('Webapp delegates the runtime test environment to deploy acceptance by CLI', async () => {
  assert.equal(await exists(join(repositoryRoot, 'package.json')), false)
  assert.equal(await exists(join(repositoryRoot, 'scripts')), false)
  assert.equal(await exists(join(repositoryRoot, 'docs/api-runtime-ledger.md')), false)

  // 旧的薄包装已删除：本地验收环境改为子进程调用 deploy CLI，不再跨模块 import。
  assert.equal(await exists(join(webappRoot, 'tests/e2e/system/local-environment.mjs')), false)
  const packageJson = JSON.parse(await readFile(join(webappRoot, 'package.json'), 'utf8'))
  assert.match(
    packageJson.scripts['acceptance:local'],
    /deploy\/acceptance\/bin\/beecodeai-runtime-test\.mjs/,
  )
})

test('top-level product modules are only daemon, server, webapp, and deploy', async () => {
  // poc/ 是原型目录（见 ignoredTopLevelDirectories），不算产品模块；这里断言的是产品模块集合。
  assert.deepEqual(await topLevelSourceDirectories(), ['daemon', 'deploy', 'server', 'webapp'])
})

test('top-level modules have no JavaScript or TypeScript imports across network boundaries', async () => {
  assert.deepEqual(await crossModuleImports(), [])
})
