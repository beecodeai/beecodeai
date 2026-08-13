import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createHeavyOperations } from '../../src/services/heavy-operations'

async function prepareHeavyRoot(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
  await Promise.all([
    writeFile(join(path, 'cgroup.controllers'), 'cpu memory pids'),
    writeFile(join(path, 'cgroup.subtree_control'), '+cpu +memory +pids'),
    writeFile(join(path, 'cpu.max'), '100000 100000'),
    writeFile(join(path, 'memory.high'), '1000'),
    writeFile(join(path, 'memory.max'), '2000'),
    writeFile(join(path, 'pids.max'), '10'),
  ])
}

describe('Daemon heavy owner operations', () => {
  it('claims a cgroup, starts a detached process, and assigns only the child pid', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    const spawn = vi.fn(() => {
      queueMicrotask(() => child.emit('spawn'))
      return child as never
    })
    const operations = createHeavyOperations({ heavyRoot: () => heavyRoot, spawn })

    await expect(operations.start('build', ['node', '-e', 'work()'])).resolves.toEqual({
      name: 'build',
      pid: 4321,
      status: 'started',
    })
    expect(spawn).toHaveBeenCalledWith('node', ['-e', 'work()'], {
      detached: true,
      env: process.env,
      stdio: 'ignore',
    })
    expect(await readFile(join(heavyRoot, 'build', 'cgroup.procs'), 'utf8')).toBe('4321')
    expect(await readFile(join(heavyRoot, 'build', 'cgroup.procs'), 'utf8')).not.toBe(
      String(process.pid),
    )
    expect(child.unref).toHaveBeenCalledTimes(1)
  })

  it('removes the claimed cgroup and terminates the child when pid assignment fails', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-fail-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), {
      pid: undefined,
      kill: vi.fn(),
      unref: vi.fn(),
    })
    const removeWorkloadDir = vi.fn(async () => undefined)
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => child as never),
      removeWorkloadDir,
    })

    await expect(operations.start('build', ['node'])).rejects.toThrow('PID')
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build'))
  })

  it('terminates and cleans a child that reports an asynchronous spawn error', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-error-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), { pid: 4321, kill: vi.fn(), unref: vi.fn() })
    const removeWorkloadDir = vi.fn(async () => undefined)
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('error', new Error('spawn failed')))
        return child as never
      }),
      removeWorkloadDir,
    })

    await expect(operations.start('build', ['node'])).rejects.toThrow('spawn failed')
    expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build'))
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('rejects a concurrent claim before spawning a second child', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-concurrent-'))
    await prepareHeavyRoot(heavyRoot)
    await mkdir(join(heavyRoot, 'build'))
    await writeFile(join(heavyRoot, 'build', 'cgroup.procs'), '4321')
    const spawn = vi.fn()
    const operations = createHeavyOperations({ heavyRoot: () => heavyRoot, spawn })

    await expect(operations.start('build', ['node'])).rejects.toThrow('已在运行中')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('cleans a child that exits while its PID is being assigned', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-fast-exit-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    let releaseAssignment!: () => void
    const assignment = new Promise<void>((resolve) => {
      releaseAssignment = resolve
    })
    const removeWorkloadDir = vi.fn(async () => undefined)
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      assignProcess: vi.fn(async () => assignment),
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    const starting = operations.start('build', ['node'])
    await vi.waitFor(() => expect(child.listenerCount('exit')).toBe(1))
    child.emit('exit', 0, null)
    releaseAssignment()
    await starting
    await vi.waitFor(() => expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build')))
  })

  it('cleans the claim after the detached child exits without moving the Daemon', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-exit-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    const removeWorkloadDir = vi.fn(async () => undefined)
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await operations.start('build', ['node'])
    child.emit('exit', 0, null)
    await vi.waitFor(() => expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build')))
    expect(await readFile(join(heavyRoot, 'build', 'cgroup.procs'), 'utf8')).toBe('4321')
  })

  it('treats child-exit cleanup racing with stop removal as a successful stop', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-stop-race-'))
    await prepareHeavyRoot(heavyRoot)
    await mkdir(join(heavyRoot, 'build'))
    await writeFile(join(heavyRoot, 'build', 'cgroup.procs'), '4321')
    const removeWorkloadDir = vi.fn(async () => {
      const error = new Error('gone') as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    })
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await expect(operations.stop('build')).resolves.toBeUndefined()
  })
})
