import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { cleanupOwnedEnvironment } from '../environment/cleanup.mjs'

/**
 * 每个用例用独立临时根：以前直接用仓库里的 `tmp/runtime-test`，跑测试会把真实的验收
 * 报告和正在运行的环境目录一起删掉（环境清理只拥有自己的 `<id>` 子目录，测试却删了整棵树）。
 */
async function ownedRoots() {
  const repositoryTmpRoot = await mkdtemp(join(tmpdir(), 'acceptance-cleanup-'))
  return {
    repositoryTmpRoot,
    environmentRoot: resolve(repositoryTmpRoot, 'environments/run-1234'),
    reportRoot: resolve(repositoryTmpRoot, 'reports/run-1234'),
  }
}

test('removes only the owned environment root and retains the external report root', async () => {
  const { repositoryTmpRoot, environmentRoot, reportRoot } = await ownedRoots()
  try {
    await mkdir(environmentRoot, { recursive: true })
    await mkdir(reportRoot, { recursive: true })
    await writeFile(resolve(environmentRoot, 'owned.txt'), 'environment\n')
    await writeFile(resolve(reportRoot, 'report.json'), '{}\n')

    await cleanupOwnedEnvironment({ repositoryTmpRoot, environmentRoot, reportRoot })

    await assert.rejects(readFile(resolve(environmentRoot, 'owned.txt'), 'utf8'), /ENOENT/)
    assert.equal(await readFile(resolve(reportRoot, 'report.json'), 'utf8'), '{}\n')
  } finally {
    await rm(repositoryTmpRoot, { recursive: true, force: true })
  }
})

test('refuses broad, unrelated, or nested report cleanup paths', async () => {
  const { repositoryTmpRoot, environmentRoot, reportRoot } = await ownedRoots()
  try {
    await assert.rejects(
      cleanupOwnedEnvironment({
        repositoryTmpRoot,
        environmentRoot: repositoryTmpRoot,
        reportRoot,
      }),
      /owned environment path/,
    )
    await assert.rejects(
      cleanupOwnedEnvironment({
        repositoryTmpRoot,
        environmentRoot,
        reportRoot: resolve(environmentRoot, 'reports'),
      }),
      /outside the environment root/,
    )
    await assert.rejects(
      cleanupOwnedEnvironment({
        repositoryTmpRoot,
        environmentRoot: resolve(repositoryTmpRoot, '../unrelated/run-1234'),
        reportRoot,
      }),
      /owned environment path/,
    )
  } finally {
    await rm(repositoryTmpRoot, { recursive: true, force: true })
  }
})
