import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import test, { afterEach } from 'node:test'
import { cleanupOwnedEnvironment } from '../environment/cleanup.mjs'

const repositoryTmpRoot = resolve('tmp/runtime-test')
const environmentRoot = resolve(repositoryTmpRoot, 'environments/run-1234')
const reportRoot = resolve(repositoryTmpRoot, 'reports/run-1234')

afterEach(() => rm(repositoryTmpRoot, { recursive: true, force: true }))

test('removes only the owned environment root and retains the external report root', async () => {
  await mkdir(environmentRoot, { recursive: true })
  await mkdir(reportRoot, { recursive: true })
  await writeFile(resolve(environmentRoot, 'owned.txt'), 'environment\n')
  await writeFile(resolve(reportRoot, 'report.json'), '{}\n')

  await cleanupOwnedEnvironment({ repositoryTmpRoot, environmentRoot, reportRoot })

  await assert.rejects(readFile(resolve(environmentRoot, 'owned.txt'), 'utf8'), /ENOENT/)
  assert.equal(await readFile(resolve(reportRoot, 'report.json'), 'utf8'), '{}\n')
})

test('refuses broad, unrelated, or nested report cleanup paths', async () => {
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
      environmentRoot: resolve('unrelated/run-1234'),
      reportRoot,
    }),
    /owned environment path/,
  )
})
