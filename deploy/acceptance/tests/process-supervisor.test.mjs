import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createDaemonSupervisor } from '../environment/process-supervisor.mjs'

class FakeChild extends EventEmitter {
  constructor(pid) {
    super()
    this.pid = pid
  }
}

test('restarts nonzero daemon exits with the same launch operation and bounded budget', async () => {
  const children = []
  const starts = []
  const observedStarts = []
  const supervisor = createDaemonSupervisor({
    maxRestarts: 2,
    startProcess: () => {
      const child = new FakeChild(100 + starts.length)
      starts.push(child)
      return child
    },
    stopProcess: async (child) => children.push(child.pid),
    onStart: async (child, restartCount) => observedStarts.push([child.pid, restartCount]),
  })

  assert.equal(supervisor.start().pid, 100)
  starts[0].emit('exit', 1, null)
  await supervisor.whenIdle()
  assert.equal(starts[1].pid, 101)
  starts[1].emit('exit', 2, null)
  await supervisor.whenIdle()
  assert.equal(starts[2].pid, 102)
  assert.deepEqual(observedStarts, [
    [100, 0],
    [101, 1],
    [102, 2],
  ])

  await supervisor.stop()
  assert.deepEqual(children, [102])
})

test('fails on clean daemon exit and when the restart budget is exhausted', async () => {
  const cleanChildren = []
  const clean = createDaemonSupervisor({
    maxRestarts: 1,
    startProcess: () => {
      const child = new FakeChild(201 + cleanChildren.length)
      cleanChildren.push(child)
      return child
    },
    stopProcess: async () => {},
  })
  clean.start().emit('exit', 0, null)
  await assert.rejects(clean.failure, /exited with code 0/)

  const failedChildren = []
  const failed = createDaemonSupervisor({
    maxRestarts: 1,
    startProcess: () => {
      const child = new FakeChild(301 + failedChildren.length)
      failedChildren.push(child)
      return child
    },
    stopProcess: async () => {},
  })
  failed.start().emit('exit', 1, null)
  await failed.whenIdle()
  failedChildren[1].emit('exit', 1, null)
  await assert.rejects(failed.failure, /restart budget exhausted/)
})

test('does not restart after teardown begins', async () => {
  const children = []
  const supervisor = createDaemonSupervisor({
    maxRestarts: 2,
    startProcess: () => {
      const child = new FakeChild(401 + children.length)
      children.push(child)
      return child
    },
    stopProcess: async () => {},
  })

  const child = supervisor.start()
  await supervisor.stop()
  child.emit('exit', 1, null)
  await supervisor.whenIdle()
  assert.equal(children.length, 1)
})

test('waits for asynchronous start bookkeeping after every launch', async () => {
  const children = []
  const persisted = []
  let releasePersist
  const supervisor = createDaemonSupervisor({
    maxRestarts: 1,
    startProcess: () => {
      const child = new FakeChild(501 + children.length)
      children.push(child)
      return child
    },
    stopProcess: async () => {},
    onStart: async (child) => {
      await new Promise((resolve) => {
        releasePersist = resolve
      })
      persisted.push(child.pid)
    },
  })

  supervisor.start()
  let ready = false
  const readiness = supervisor.whenReady().then(() => {
    ready = true
  })
  await Promise.resolve()
  assert.equal(ready, false)
  releasePersist()
  await readiness
  assert.deepEqual(persisted, [501])

  children[0].emit('exit', 1, null)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(children.length, 2)
  releasePersist()
  await supervisor.whenIdle()
  assert.deepEqual(persisted, [501, 502])
  await supervisor.stop()
})

test('exposes asynchronous start bookkeeping failures', async () => {
  const supervisor = createDaemonSupervisor({
    maxRestarts: 0,
    startProcess: () => new FakeChild(601),
    stopProcess: async () => {},
    onStart: async () => {
      throw new Error('manifest write failed')
    },
  })

  supervisor.start()
  await assert.rejects(supervisor.whenReady(), /manifest write failed/)
  await assert.rejects(supervisor.failure, /manifest write failed/)
  await supervisor.stop()
})
