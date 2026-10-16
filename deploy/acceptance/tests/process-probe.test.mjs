import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collectDescendants,
  createProcessProbe,
  parsePosixProcessTable,
  readProcessTable,
} from '../verifier/process-probe.mjs'

test('parses ps pid/ppid/command where the command may contain spaces', () => {
  const table = parsePosixProcessTable(
    '  10   1 sleep 60\n  11  10 /usr/bin/ps -axo pid=,ppid=,command=\nnot-a-row\n',
  )
  assert.deepEqual(table, [
    { pid: 10, parentPid: 1, command: 'sleep 60' },
    { pid: 11, parentPid: 10, command: '/usr/bin/ps -axo pid=,ppid=,command=' },
  ])
})

test('collects transitive descendants and ignores siblings', () => {
  const processes = [
    { pid: 1, parentPid: 0, command: 'daemon' },
    { pid: 2, parentPid: 1, command: 'worker' },
    { pid: 3, parentPid: 2, command: 'sleep 60' },
    { pid: 9, parentPid: 0, command: 'unrelated' },
  ]
  assert.deepEqual([...collectDescendants(1, processes)].sort((left, right) => left - right), [
    1, 2, 3,
  ])
})

test('rejects non-POSIX control hosts', () => {
  assert.throws(() => readProcessTable('win32'), /process probe is unavailable/u)
})

test('ignores a matching descendant that already existed at baseline', async () => {
  let clock = 0
  const table = [
    { pid: 1, parentPid: 0, command: 'daemon' },
    { pid: 2, parentPid: 1, command: 'sleep 60' },
  ]
  const probe = createProcessProbe({
    rootPid: 1,
    readProcesses: () => table,
    now: () => clock,
    wait: async () => {
      clock += 10
    },
  })
  await assert.rejects(
    probe.waitForNewDescendants({ match: /sleep 60/u, timeoutMs: 50 }),
    /Timed out waiting/u,
  )
})

test('returns the stable snapshot of newly started matching descendants', async () => {
  let clock = 0
  let table = [
    { pid: 1, parentPid: 0, command: 'daemon' },
    { pid: 2, parentPid: 1, command: 'worker' },
  ]
  const probe = createProcessProbe({
    rootPid: 1,
    readProcesses: () => table,
    now: () => clock,
    wait: async () => {
      clock += 10
    },
  })
  await assert.rejects(
    probe.waitForNewDescendants({ match: /sleep 60/u, timeoutMs: 50 }),
    /Timed out waiting/u,
  )
  table = [...table, { pid: 3, parentPid: 2, command: 'sleep 60' }]
  const found = await probe.waitForNewDescendants({ match: /sleep 60/u, timeoutMs: 100 })
  assert.deepEqual(found, [{ pid: 3, parentPid: 2, command: 'sleep 60' }])
})

test('waitStopped reports alive pids as not stopped and dead pids as stopped', async () => {
  let clock = 0
  const probe = createProcessProbe({
    rootPid: process.pid,
    readProcesses: () => [],
    now: () => clock,
    wait: async () => {
      clock += 10
    },
  })
  assert.equal(await probe.waitStopped([1], 20), false)
  assert.equal(await probe.waitStopped([4_000_000], 20), true)
})
