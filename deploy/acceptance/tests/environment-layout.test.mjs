import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, rm, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import test, { afterEach } from 'node:test'
import { productBuildCommand } from '../environment/commands.mjs'
import {
  createEnvironmentLayout,
  repositoryRuntimeTestRoot,
} from '../environment/layout.mjs'

const repositoryRoot = resolve('../../')
const environmentId = 'layout-test-1234'
const runtimeTestRoot = repositoryRuntimeTestRoot(repositoryRoot)
const execFileAsync = promisify(execFile)

afterEach(() => rm(runtimeTestRoot, { recursive: true, force: true }))

test('builds Server and Daemon with Bun', () => {
  assert.equal(productBuildCommand('server'), 'bun')
  assert.equal(productBuildCommand('daemon'), 'bun')
  assert.equal(productBuildCommand('webapp'), 'npm')
})

test('creates isolated runtime and report roots under repository tmp', async () => {
  const layout = await createEnvironmentLayout({ repositoryRoot, environmentId })

  assert.equal(layout.environmentRoot, resolve(runtimeTestRoot, 'environments', environmentId))
  assert.equal(layout.reportRoot, resolve(runtimeTestRoot, 'reports', environmentId))
  assert.equal(Object.hasOwn(layout, 'homeRoot'), false)
  assert.equal(layout.daemonDataRoot, resolve(layout.environmentRoot, 'daemon'))
  assert.equal(layout.attachmentRoot, resolve(layout.environmentRoot, 'attachments'))
  assert.equal(layout.fixtureRepoRoot, resolve(layout.environmentRoot, 'fixture-repo'))
  assert.equal((await stat(resolve(layout.fixtureRepoRoot, '.git'))).isDirectory(), true)
  assert.equal(await readFile(resolve(layout.fixtureRepoRoot, 'README.md'), 'utf8'), '# Runtime test fixture\n')
  const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: layout.fixtureRepoRoot,
  })
  assert.match(stdout.trim(), /^[0-9a-f]{40}$/)
  assert.equal((await stat(layout.reportRoot)).isDirectory(), true)
  await assert.rejects(stat(resolve(layout.environmentRoot, 'home')), /ENOENT/)
})

test('rejects environment identifiers that could escape ownership roots', async () => {
  await assert.rejects(
    createEnvironmentLayout({ repositoryRoot, environmentId: '../outside' }),
    /environmentId/,
  )
  await assert.rejects(
    createEnvironmentLayout({ repositoryRoot, environmentId: 'nested/run' }),
    /environmentId/,
  )
})
