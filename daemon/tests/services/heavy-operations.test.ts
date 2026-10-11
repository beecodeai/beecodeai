import { spawn as nodeSpawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdirSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { createHeavyOperations, type HeavyOperations } from '../../src/services/heavy-operations'
import { taskSessionWrappersDir } from '../../src/services/task-paths'
import { encodeSessionContext } from '../../src/session-context'

function createTestHeavyOperations(options: Parameters<typeof createHeavyOperations>[0]) {
  return createHeavyOperations({
    waitLauncherReady: async (child, cgroupPath) => {
      await writeFile(join(cgroupPath, 'cgroup.procs'), String(child.pid))
    },
    ...options,
  })
}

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

const sessionId = 330000
const taskId = 513
const sessionContext = encodeSessionContext({
  serverUrl: 'http://127.0.0.1:9627',
  daemonUrl: 'http://127.0.0.1:9628',
  sessionId,
  agentId: 508284,
  taskId,
  computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
})

function requestEnv(path = process.env.PATH ?? ''): Record<string, string> {
  return {
    PATH: path,
    HOME: '/home/caller',
    LANG: 'zh_CN.UTF-8',
    BEECODEAI_SESSION_CONTEXT: sessionContext,
  }
}

function startHeavy(
  operations: HeavyOperations,
  name: string,
  argv: string[],
  cwd = process.cwd(),
  env = requestEnv(),
) {
  return operations.start(name, argv, cwd, env)
}

describe('Daemon heavy owner operations', () => {
  it('uses the request cwd and cleaned caller environment for resolution and spawn', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-caller-env-'))
    await prepareHeavyRoot(heavyRoot)
    const cwd = await mkdtemp(join(tmpdir(), 'heavy-operations-cwd-'))
    const bin = await mkdtemp(join(tmpdir(), 'heavy-operations-bin-'))
    const command = join(bin, 'caller-only-command')
    await writeFile(command, '#!/bin/bash\nexit 0\n')
    await chmod(command, 0o755)
    const wrappersDir = taskSessionWrappersDir(taskId, sessionId)
    const env = requestEnv([wrappersDir, bin, '/usr/bin'].join(delimiter))
    env.CUSTOM_VALUE = 'literal value'
    const child = Object.assign(new EventEmitter(), {
      pid: 4321,
      unref: vi.fn(),
    })
    const spawn = vi.fn(() => {
      queueMicrotask(() => child.emit('spawn'))
      return child as never
    })
    const operations = createTestHeavyOperations({ heavyRoot: () => heavyRoot, spawn })

    await expect(
      operations.start('build', ['caller-only-command', '', 'Unicode-中文'], cwd, env),
    ).resolves.toMatchObject({ name: 'build', pid: 4321, status: 'started' })
    expect(spawn).toHaveBeenCalledWith(
      '/bin/bash',
      expect.arrayContaining(['caller-only-command', '', 'Unicode-中文']),
      {
        cwd,
        detached: true,
        env: {
          PATH: [bin, '/usr/bin'].join(delimiter),
          HOME: '/home/caller',
          LANG: 'zh_CN.UTF-8',
          CUSTOM_VALUE: 'literal value',
        },
        stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      },
    )
  })

  it('resolves a relative executable from the request cwd', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-relative-root-'))
    await prepareHeavyRoot(heavyRoot)
    const cwd = await mkdtemp(join(tmpdir(), 'heavy-operations-relative-cwd-'))
    const command = join(cwd, 'relative-tool')
    await writeFile(command, '#!/bin/bash\nexit 0\n')
    await chmod(command, 0o755)
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    const waitLauncherReady = vi.fn(async () => undefined)
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitLauncherReady,
    })

    await expect(
      startHeavy(operations, 'relative', ['./relative-tool'], cwd),
    ).resolves.toMatchObject({
      pid: 4321,
    })
    expect(waitLauncherReady).toHaveBeenCalledWith(child, join(heavyRoot, 'relative'), {
      path: await realpath(command),
      interpreter: await realpath('/bin/bash'),
    })
  })

  it('resolves a relative PATH entry from the request cwd', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-relative-path-root-'))
    await prepareHeavyRoot(heavyRoot)
    const cwd = await mkdtemp(join(tmpdir(), 'heavy-operations-relative-path-cwd-'))
    const bin = join(cwd, 'bin')
    await mkdir(bin)
    const command = join(bin, 'relative-path-command')
    await writeFile(command, '#!/bin/bash\nexit 0\n')
    await chmod(command, 0o755)
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    const waitLauncherReady = vi.fn(async () => undefined)
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitLauncherReady,
    })

    await expect(
      startHeavy(operations, 'relative-path', ['relative-path-command'], cwd, requestEnv('bin')),
    ).resolves.toMatchObject({ pid: 4321 })
    expect(waitLauncherReady).toHaveBeenCalledWith(child, join(heavyRoot, 'relative-path'), {
      path: await realpath(command),
      interpreter: await realpath('/bin/bash'),
    })
  })

  it('treats an empty PATH entry as the request cwd', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-empty-path-root-'))
    await prepareHeavyRoot(heavyRoot)
    const cwd = await mkdtemp(join(tmpdir(), 'heavy-operations-empty-path-cwd-'))
    const command = join(cwd, 'cwd-path-command')
    await writeFile(command, '#!/bin/bash\nexit 0\n')
    await chmod(command, 0o755)
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    const waitLauncherReady = vi.fn(async () => undefined)
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitLauncherReady,
    })

    await expect(
      startHeavy(
        operations,
        'empty-path',
        ['cwd-path-command'],
        cwd,
        requestEnv(`${delimiter}/usr/bin`),
      ),
    ).resolves.toMatchObject({ pid: 4321 })
    expect(waitLauncherReady).toHaveBeenCalledWith(child, join(heavyRoot, 'empty-path'), {
      path: await realpath(command),
      interpreter: await realpath('/bin/bash'),
    })
  })

  it('does not resolve a bare command from the Daemon PATH', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-daemon-path-root-'))
    await prepareHeavyRoot(heavyRoot)
    const daemonBin = await mkdtemp(join(tmpdir(), 'heavy-operations-daemon-path-bin-'))
    const command = join(daemonBin, 'daemon-only-command')
    await writeFile(command, '#!/bin/bash\nexit 0\n')
    await chmod(command, 0o755)
    const spawn = vi.fn()
    const operations = createHeavyOperations({ heavyRoot: () => heavyRoot, spawn })
    const previousPath = process.env.PATH
    process.env.PATH = daemonBin
    try {
      await expect(
        startHeavy(
          operations,
          'daemon-path',
          ['daemon-only-command'],
          process.cwd(),
          requestEnv(''),
        ),
      ).rejects.toThrow('exec 目标不可执行')
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
    }
    expect(spawn).not.toHaveBeenCalled()
  })

  it('rejects a missing or non-directory cwd before creating a claim', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-invalid-cwd-root-'))
    await prepareHeavyRoot(heavyRoot)
    const missingCwd = join(heavyRoot, 'missing-cwd')
    const fileCwd = join(heavyRoot, 'file-cwd')
    await writeFile(fileCwd, 'not a directory')
    const spawn = vi.fn()
    const removeWorkloadDir = vi.fn()
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn,
      removeWorkloadDir,
    })

    await expect(
      startHeavy(operations, 'missing', ['/bin/true'], missingCwd),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(startHeavy(operations, 'file', ['/bin/true'], fileCwd)).rejects.toThrow(
      'cwd 不是目录',
    )
    expect(spawn).not.toHaveBeenCalled()
    expect(removeWorkloadDir).not.toHaveBeenCalled()
  })

  it('places the launcher in the cgroup before it execs the user command', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-'))
    await prepareHeavyRoot(heavyRoot)
    const ready = new PassThrough()
    const child = Object.assign(new EventEmitter(), {
      pid: process.pid,
      stdio: [null, null, null, ready],
      unref: vi.fn(),
    })
    const spawn = vi.fn(() => {
      queueMicrotask(() => {
        child.emit('spawn')
        ready.end('BEECODEAI_HEAVY_READY\n')
      })
      return child as never
    })
    const operations = createHeavyOperations({ heavyRoot: () => heavyRoot, spawn })
    const cwd = process.cwd()
    const env = requestEnv()

    await expect(
      startHeavy(operations, 'build', ['node', '-e', 'work()'], cwd, env),
    ).resolves.toEqual({
      name: 'build',
      pid: process.pid,
      status: 'started',
    })
    expect(spawn).toHaveBeenCalledWith(
      '/bin/bash',
      [
        '-c',
        'if ! printf "%s" "$$" > "$1"; then exit 70; fi; if ! printf "BEECODEAI_HEAVY_READY\\n" >&3; then exit 71; fi; exec 3>&-; shift; shopt -s execfail; if ! exec "$@"; then exit 72; fi',
        'beecodeai-heavy-launch',
        join(heavyRoot, 'build', 'cgroup.procs'),
        'node',
        '-e',
        'work()',
      ],
      {
        cwd,
        detached: true,
        env: {
          PATH: env.PATH,
          HOME: '/home/caller',
          LANG: 'zh_CN.UTF-8',
        },
        stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      },
    )
    expect(child.unref).toHaveBeenCalledTimes(1)
    expect(ready.readableEnded).toBe(true)
    expect(ready.listenerCount('data')).toBe(0)
    expect(ready.listenerCount('end')).toBe(0)
    expect(ready.listenerCount('error')).toBe(0)
  })

  it.each(['', 'UNEXPECTED\n'])(
    'fails closed when launcher readiness is %j',
    async (readinessValue) => {
      const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-readiness-'))
      await prepareHeavyRoot(heavyRoot)
      const ready = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        pid: 4321,
        stdio: [null, null, null, ready],
        kill: vi.fn(() => {
          queueMicrotask(() => child.emit('exit', null, 'SIGTERM'))
          return true
        }),
        unref: vi.fn(),
      })
      const removeWorkloadDir = vi.fn(async (path) => rm(path, { recursive: true }))
      const operations = createHeavyOperations({
        heavyRoot: () => heavyRoot,
        spawn: vi.fn(() => {
          queueMicrotask(() => {
            child.emit('spawn')
            ready.end(readinessValue)
          })
          return child as never
        }),
        waitPopulatedZero: vi.fn(async () => true),
        removeWorkloadDir,
      })

      await expect(startHeavy(operations, 'build', ['node'])).rejects.toThrow(
        'heavy launcher readiness 无效',
      )
      expect(child.kill).toHaveBeenCalledTimes(1)
      expect(ready.readableEnded).toBe(true)
      expect(ready.listenerCount('data')).toBe(0)
      expect(ready.listenerCount('end')).toBe(0)
      expect(ready.listenerCount('error')).toBe(0)
      expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build'))
    },
  )

  it('rejects and removes the claim when the real launcher cannot attach itself', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-attach-failure-'))
    await prepareHeavyRoot(heavyRoot)
    const removeWorkloadDir = vi.fn(async (path) => rm(path, { recursive: true }))
    const spawn = vi.fn<typeof nodeSpawn>((command, args, options) => {
      mkdirSync(args?.[3] as string)
      return nodeSpawn(command, args, options)
    })
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn,
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await expect(startHeavy(operations, 'build', ['/bin/sleep', '10'])).rejects.toThrow()
    expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build'))
    await expect(startHeavy(operations, 'build', ['/bin/sleep', '10'])).rejects.not.toThrow(
      '目录已存在',
    )
    expect(spawn).toHaveBeenCalledTimes(2)
  })

  it('rejects an X_OK script with a missing interpreter before creating a claim', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-exec-failure-'))
    await prepareHeavyRoot(heavyRoot)
    const command = join(heavyRoot, 'bad-shebang')
    await writeFile(command, '#!/definitely/missing/st6-interpreter\n')
    await chmod(command, 0o755)
    const removeWorkloadDir = vi.fn(async (path) => rm(path, { recursive: true }))
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await expect(startHeavy(operations, 'build', [command])).rejects.toThrow('exec')
    expect(removeWorkloadDir).not.toHaveBeenCalled()
  })

  it('rejects and removes the claim when the real launcher cannot exec an X_OK binary', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-kernel-exec-failure-'))
    await prepareHeavyRoot(heavyRoot)
    const command = join(heavyRoot, 'invalid-elf')
    await writeFile(command, Buffer.from('7f454c46010203', 'hex'))
    await chmod(command, 0o755)
    const removeWorkloadDir = vi.fn(async (path) => rm(path, { recursive: true }))
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await expect(startHeavy(operations, 'build', [command])).rejects.toThrow('exec')
    expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build'))
  })

  it('treats a command that exits immediately after readiness as started', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-fast-exit-ok-'))
    await prepareHeavyRoot(heavyRoot)
    const removeWorkloadDir = vi.fn(async (path: string) => rm(path, { recursive: true }))
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await expect(startHeavy(operations, 'build', ['/bin/true'])).resolves.toMatchObject({
      name: 'build',
      status: 'started',
    })
    await vi.waitFor(() => expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build')))
    await expect(startHeavy(operations, 'build', ['/bin/true'])).resolves.toMatchObject({
      status: 'started',
    })
  })

  it('rejects a non-executable command before spawning or creating a claim', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-executable-'))
    await prepareHeavyRoot(heavyRoot)
    const spawn = vi.fn()
    const removeWorkloadDir = vi.fn(async (path) => rm(path, { recursive: true }))
    const operations = createHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn,
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await expect(
      startHeavy(operations, 'build', ['/definitely/missing/st6-command']),
    ).rejects.toThrow('exec 目标不可执行')
    expect(spawn).not.toHaveBeenCalled()
    expect(removeWorkloadDir).not.toHaveBeenCalled()
  })

  it('kills, waits for empty, removes the claim, and permits the same name after assignment fails', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-fail-'))
    await prepareHeavyRoot(heavyRoot)
    const order: string[] = []
    const failedChild = Object.assign(new EventEmitter(), {
      pid: 4321,
      kill: vi.fn(() => {
        order.push('kill')
        queueMicrotask(() => {
          order.push('exit')
          failedChild.emit('exit', null, 'SIGTERM')
        })
        return true
      }),
      unref: vi.fn(),
    })
    const replacementChild = Object.assign(new EventEmitter(), { pid: 5678, unref: vi.fn() })
    let spawnCount = 0
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        const child = spawnCount++ === 0 ? failedChild : replacementChild
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitLauncherReady: vi.fn(async (child) => {
        if (child.pid === 4321) throw new Error('launcher readiness failed')
      }),
      waitPopulatedZero: vi.fn(async (path) => {
        order.push('wait-empty')
        expect(failedChild.kill).toHaveBeenCalledTimes(1)
        await writeFile(join(path, 'cgroup.procs'), '')
        return true
      }),
      removeWorkloadDir: vi.fn(async (path) => {
        order.push('remove')
        expect(await readFile(join(path, 'cgroup.procs'), 'utf8')).toBe('')
        await rm(path, { recursive: true })
      }),
    })

    await expect(startHeavy(operations, 'build', ['node'])).rejects.toThrow(
      'launcher readiness failed',
    )
    expect(order).toEqual(['kill', 'exit', 'wait-empty', 'remove'])
    await expect(startHeavy(operations, 'build', ['node'])).resolves.toMatchObject({ pid: 5678 })
  })

  it('preserves the start failure and exposes a cleanup failure', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-cleanup-error-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), {
      pid: 4321,
      kill: vi.fn(() => {
        queueMicrotask(() => child.emit('exit', null, 'SIGTERM'))
        return true
      }),
      unref: vi.fn(),
    })
    const startError = new Error('launcher readiness failed')
    const cleanupError = new Error('claim remained populated')
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitLauncherReady: vi.fn(async () => {
        throw startError
      }),
      waitPopulatedZero: vi.fn(async () => {
        throw cleanupError
      }),
    })

    const failure = await startHeavy(operations, 'build', ['node']).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).cause).toBe(startError)
    expect((failure as AggregateError).errors).toEqual([startError, cleanupError])
  })

  it('removes an empty claim directly when spawn throws before returning a child', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-sync-spawn-error-'))
    await prepareHeavyRoot(heavyRoot)
    const removeWorkloadDir = vi.fn(async (path) => rm(path, { recursive: true }))
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        throw new Error('spawn threw')
      }),
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await expect(startHeavy(operations, 'build', ['node'])).rejects.toThrow('spawn threw')
    expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build'))
    await expect(startHeavy(operations, 'build', ['node'])).rejects.toThrow('spawn threw')
  })

  it('preserves the start failure when claim removal also fails', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-remove-error-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), {
      pid: 4321,
      kill: vi.fn(() => {
        queueMicrotask(() => child.emit('exit', null, 'SIGTERM'))
        return true
      }),
      unref: vi.fn(),
    })
    const startError = new Error('launcher readiness failed')
    const removeError = new Error('rmdir busy')
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitLauncherReady: vi.fn(async () => {
        throw startError
      }),
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir: vi.fn(async () => {
        throw removeError
      }),
    })

    const failure = await startHeavy(operations, 'build', ['node']).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).cause).toBe(startError)
    expect((failure as AggregateError).errors).toEqual([startError, removeError])
  })

  it('terminates and cleans a child that reports an asynchronous spawn error', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-error-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), { pid: 4321, kill: vi.fn(), unref: vi.fn() })
    const removeWorkloadDir = vi.fn(async () => undefined)
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('error', new Error('spawn failed')))
        return child as never
      }),
      removeWorkloadDir,
    })

    await expect(startHeavy(operations, 'build', ['node'])).rejects.toThrow('spawn failed')
    expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build'))
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('rejects a concurrent claim before spawning a second child', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-concurrent-'))
    await prepareHeavyRoot(heavyRoot)
    await mkdir(join(heavyRoot, 'build'))
    await writeFile(join(heavyRoot, 'build', 'cgroup.procs'), '4321')
    const spawn = vi.fn()
    const operations = createTestHeavyOperations({ heavyRoot: () => heavyRoot, spawn })

    await expect(startHeavy(operations, 'build', ['node'])).rejects.toThrow('已在运行中')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('cleans a child that exits while launcher readiness is pending', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-fast-exit-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    let releaseReadiness!: () => void
    const readiness = new Promise<void>((resolve) => {
      releaseReadiness = resolve
    })
    const removeWorkloadDir = vi.fn(async () => undefined)
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitLauncherReady: vi.fn(async () => readiness),
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    const starting = startHeavy(operations, 'build', ['node'])
    await vi.waitFor(() => expect(child.listenerCount('exit')).toBe(1))
    child.emit('exit', 0, null)
    releaseReadiness()
    await starting
    await vi.waitFor(() => expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build')))
  })

  it('cleans the claim after the detached child exits without moving the Daemon', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-exit-'))
    await prepareHeavyRoot(heavyRoot)
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    const removeWorkloadDir = vi.fn(async () => undefined)
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await startHeavy(operations, 'build', ['node'])
    child.emit('exit', 0, null)
    await vi.waitFor(() => expect(removeWorkloadDir).toHaveBeenCalledWith(join(heavyRoot, 'build')))
    expect(await readFile(join(heavyRoot, 'build', 'cgroup.procs'), 'utf8')).toBe('4321')
  })

  it('reports exit cleanup failure and retries it on stop', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-exit-failure-'))
    await prepareHeavyRoot(heavyRoot)
    const cgroupPath = join(heavyRoot, 'build')
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    const cleanupError = new Error('rmdir busy')
    const waitPopulatedZero = vi.fn(async () => {
      await writeFile(join(cgroupPath, 'cgroup.procs'), '')
      return true
    })
    const removeWorkloadDir = vi.fn(async () => {
      throw cleanupError
    })
    const reportBackgroundError = vi.fn()
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitPopulatedZero,
      removeWorkloadDir,
      reportBackgroundError,
    })

    await startHeavy(operations, 'build', ['node'])
    child.emit('exit', 0, null)
    await vi.waitFor(() =>
      expect(reportBackgroundError).toHaveBeenCalledWith(cleanupError, {
        name: 'build',
        cgroupPath,
        phase: 'exit-cleanup',
      }),
    )
    await expect(operations.stop('build')).rejects.toBe(cleanupError)
    expect(waitPopulatedZero).toHaveBeenCalledTimes(2)
    expect(removeWorkloadDir).toHaveBeenCalledTimes(2)
    await expect(startHeavy(operations, 'build', ['node'])).rejects.toThrow('目录已存在但无活进程')
  })

  it('reports an exit wait failure without an unhandled rejection and retries it on stop', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-exit-wait-failure-'))
    await prepareHeavyRoot(heavyRoot)
    const cgroupPath = join(heavyRoot, 'build')
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    const reportBackgroundError = vi.fn(() => {
      throw new Error('reporter failed')
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const waitPopulatedZero = vi.fn(async () => false)
    const removeWorkloadDir = vi.fn(async () => undefined)
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitPopulatedZero,
      removeWorkloadDir,
      reportBackgroundError,
    })

    await startHeavy(operations, 'build', ['node'])
    child.emit('exit', 0, null)
    await vi.waitFor(() => expect(reportBackgroundError).toHaveBeenCalledTimes(1))
    expect(removeWorkloadDir).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledWith(
      '[heavy-operations] background cleanup failed',
      expect.objectContaining({
        name: 'build',
        cgroupPath,
        phase: 'exit-cleanup-reporter',
        cleanupError: expect.stringContaining('claim 未在'),
        error: expect.any(Error),
      }),
    )
    await expect(operations.stop('build')).rejects.toThrow('claim 未在')
    expect(waitPopulatedZero).toHaveBeenCalledTimes(2)
    consoleError.mockRestore()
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
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      waitPopulatedZero: vi.fn(async () => true),
      removeWorkloadDir,
    })

    await expect(operations.stop('build')).resolves.toBeUndefined()
  })

  it('recovers a claim whose exit cleanup timed out on a detached child', async () => {
    const heavyRoot = await mkdtemp(join(tmpdir(), 'heavy-operations-detached-'))
    await prepareHeavyRoot(heavyRoot)
    const cgroupPath = join(heavyRoot, 'build')
    const child = Object.assign(new EventEmitter(), { pid: 4321, unref: vi.fn() })
    const waitPopulatedZero = vi.fn(async (path: string) => {
      // A detached child (e.g. Gradle daemon) keeps the cgroup populated until
      // stop writes cgroup.kill; the exit cleanup therefore times out once.
      try {
        await readFile(join(path, 'cgroup.kill'), 'utf8')
      } catch {
        return false
      }
      await writeFile(join(path, 'cgroup.procs'), '')
      return true
    })
    const removeWorkloadDir = vi.fn(async (path: string) => rm(path, { recursive: true }))
    const reportBackgroundError = vi.fn()
    const operations = createTestHeavyOperations({
      heavyRoot: () => heavyRoot,
      spawn: vi.fn(() => {
        queueMicrotask(() => child.emit('spawn'))
        return child as never
      }),
      waitPopulatedZero,
      removeWorkloadDir,
      reportBackgroundError,
    })

    await startHeavy(operations, 'build', ['node'])
    child.emit('exit', 0, null)
    await vi.waitFor(() =>
      expect(reportBackgroundError).toHaveBeenCalledWith(expect.any(Error), {
        name: 'build',
        cgroupPath,
        phase: 'exit-cleanup',
      }),
    )
    expect(removeWorkloadDir).not.toHaveBeenCalled()

    await expect(operations.stop('build')).resolves.toBeUndefined()
    expect(waitPopulatedZero).toHaveBeenCalledTimes(2)
    expect(removeWorkloadDir).toHaveBeenCalledWith(cgroupPath)
    await expect(readFile(join(cgroupPath, 'cgroup.procs'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(startHeavy(operations, 'build', ['node'])).resolves.toMatchObject({ pid: 4321 })
  })
})
