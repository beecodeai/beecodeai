import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createSuiteCommands, runCommand, runSequence } from './run-test-suite.mjs'

test('runSequence stops after the first non-zero command', async () => {
  const calls = []

  await assert.rejects(
    runSequence(
      [
        { name: 'first', command: process.execPath, args: ['-e', 'process.exit(7)'] },
        { name: 'second', command: process.execPath, args: ['-e', 'process.exit(0)'] },
      ],
      {
        timeoutMs: 5_000,
        onStart: (name) => calls.push(name),
      },
    ),
    (error) => error.exitCode === 7 && error.commandName === 'first',
  )

  assert.deepEqual(calls, ['first'])
})

test('build-dependent runner contracts stay out of unit and follow the integration build', () => {
  assert.deepEqual(
    createSuiteCommands('full').map(({ name }) => name),
    ['build', 'runner contracts', 'unit', 'integration'],
  )
  assert.deepEqual(
    createSuiteCommands('unit').map(({ name }) => name),
    ['unit'],
  )
  assert.deepEqual(
    createSuiteCommands('integration').map(({ name }) => name),
    ['build', 'runner contracts', 'integration'],
  )
})

test('runner contracts cover the production build runtime gate', () => {
  const runnerContracts = createSuiteCommands('integration').at(1)
  assert.deepEqual(runnerContracts.args, [
    'test',
    'scripts/run-test-suite.test.mjs',
    'scripts/build-production.test.mjs',
    'scripts/copy-source-assets.test.mjs',
    'scripts/check-deleted-path-references.test.mjs',
  ])
})

test('runCommand terminates the timed-out process group and reports a non-zero failure', async (t) => {
  if (process.platform === 'win32') return
  await mkdir(new URL('../tmp/', import.meta.url), { recursive: true })
  const root = mkdtempSync(new URL('../tmp/test-suite-runner-', import.meta.url))
  const pidFile = join(root, 'pids.json')
  let pids

  t.after(async () => {
    const cleanupErrors = []
    for (const pid of Object.values(pids ?? {})) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        if (error.code !== 'ESRCH') cleanupErrors.push(error)
      }
    }
    await rm(root, { recursive: true, force: true })
    if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors)
  })

  await assert.rejects(
    runCommand(
      {
        name: 'hanging fixture',
        command: process.execPath,
        args: [
          new URL('../tests/fixtures/test-runner/hang-with-child.mjs', import.meta.url).pathname,
          pidFile,
        ],
      },
      { timeoutMs: 300, terminateGraceMs: 100, stdio: 'ignore' },
    ),
    (error) => error.code === 'TEST_SUITE_TIMEOUT' && error.exitCode !== 0,
  )

  pids = JSON.parse(readFileSync(pidFile, 'utf8'))
  assert.equal(existsSync(`/proc/${pids.parentPid}`), false)
  assert.equal(existsSync(`/proc/${pids.childPid}`), false)
})

test('runCommand returns after a timed-out process exits during the TERM grace period', async () => {
  if (process.platform === 'win32') return
  const startedAt = Date.now()

  await assert.rejects(
    runCommand(
      {
        name: 'term-responsive fixture',
        command: process.execPath,
        args: ['-e', 'setInterval(() => {}, 60_000)'],
      },
      { timeoutMs: 100, terminateGraceMs: 2_000, stdio: 'ignore' },
    ),
    (error) => error.code === 'TEST_SUITE_TIMEOUT',
  )

  assert.ok(Date.now() - startedAt < 1_000, 'runner waited for SIGKILL after the process exited')
})

test('runCommand cleans its process group when the suite runner is cancelled', async (t) => {
  if (process.platform === 'win32') return
  await mkdir(new URL('../tmp/', import.meta.url), { recursive: true })
  const root = mkdtempSync(new URL('../tmp/test-suite-cancel-', import.meta.url))
  const pidFile = join(root, 'pids.json')
  let pids

  const runner = spawn(
    process.execPath,
    [
      new URL('../tests/fixtures/test-runner/run-command-until-cancelled.mjs', import.meta.url)
        .pathname,
      pidFile,
    ],
    { stdio: 'ignore' },
  )

  t.after(async () => {
    if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL')
    for (const pid of Object.values(pids ?? {})) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    await rm(root, { recursive: true, force: true })
  })

  const deadline = Date.now() + 2_000
  while (!existsSync(pidFile) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal(existsSync(pidFile), true, 'cancellation fixture did not start')
  pids = JSON.parse(readFileSync(pidFile, 'utf8'))

  runner.kill('SIGTERM')
  const [exitCode, signal] = await once(runner, 'exit')

  assert.equal(signal, null)
  assert.equal(exitCode, 143)
  assert.equal(existsSync(`/proc/${pids.parentPid}`), false)
  assert.equal(existsSync(`/proc/${pids.childPid}`), false)
})
