import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import { access, mkdir, readFile, rmdir, writeFile } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { type HeavyWorkloadStats, readHeavyWorkloadStats } from '../resources/heavy-stats'

const POPULATED_TIMEOUT_MS = 30_000
const HEAVY_LAUNCH_READY = 'BEECODEAI_HEAVY_READY\n'
const HEAVY_LAUNCH_SCRIPT =
  'printf "%s" "$$" > "$1"; printf "BEECODEAI_HEAVY_READY\\n" >&3; exec 3>&-; shift; exec "$@"'

type Spawn = typeof nodeSpawn

export interface HeavyOperations {
  start(name: string, argv: string[]): Promise<{ name: string; pid: number; status: 'started' }>
  list(): Promise<HeavyWorkloadStats[]>
  stop(name: string): Promise<void>
}

export function createHeavyOperations(options: {
  heavyRoot(): string
  spawn?: Spawn
  waitPopulatedZero?: (cgroupPath: string, timeoutMs: number) => Promise<boolean>
  removeWorkloadDir?: (cgroupPath: string) => Promise<void>
  reportBackgroundError?: (error: unknown, context: Record<string, unknown>) => void
  waitLauncherReady?: (child: ChildProcess, cgroupPath: string) => Promise<void>
}): HeavyOperations {
  const spawn = options.spawn ?? nodeSpawn
  const waitForEmpty = options.waitPopulatedZero ?? waitPopulatedZero
  const removeWorkloadDir = options.removeWorkloadDir ?? ((path) => rmdir(path))
  const workloadCleanups = new Map<string, () => Promise<void>>()
  const reportBackgroundError = options.reportBackgroundError ?? defaultBackgroundErrorReporter
  const waitLauncherReady = options.waitLauncherReady ?? waitForLauncherReady

  return {
    async start(name, argv) {
      const heavyRoot = options.heavyRoot()
      await ensureHeavyRootReady(heavyRoot)
      const cgroupPath = join(heavyRoot, name)
      await claimWorkload(cgroupPath, name)

      let child: ChildProcess | undefined
      let spawned = false
      let assigned = false
      let exited = false
      let resolveExit!: () => void
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve
      })
      let cleanupPromise: Promise<void> | undefined
      const cleanupOnce = () => {
        if (!cleanupPromise) {
          cleanupPromise = cleanupWorkloadClaim(cgroupPath, waitForEmpty, removeWorkloadDir).then(
            () => {
              if (workloadCleanups.get(cgroupPath) === cleanupOnce) {
                workloadCleanups.delete(cgroupPath)
              }
            },
          )
        }
        return cleanupPromise
      }
      workloadCleanups.set(cgroupPath, cleanupOnce)

      try {
        const [command] = argv
        await assertExecutable(command)
        child = spawn(
          '/bin/bash',
          [
            '-c',
            HEAVY_LAUNCH_SCRIPT,
            'beecodeai-heavy-launch',
            join(cgroupPath, 'cgroup.procs'),
            ...argv,
          ],
          {
            detached: true,
            env: process.env,
            stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
          },
        )
        child.once('exit', () => {
          exited = true
          resolveExit()
          if (assigned) {
            void cleanupOnce().catch((error) =>
              safelyReportBackgroundError(reportBackgroundError, error, {
                name,
                cgroupPath,
                phase: 'exit-cleanup',
              }),
            )
          }
        })
        await waitForSpawn(child)
        spawned = true
        if (child.pid === undefined) throw new Error('heavy child PID 不可用')
        await waitLauncherReady(child, cgroupPath)
        assigned = true
        if (exited) {
          void cleanupOnce().catch((error) =>
            safelyReportBackgroundError(reportBackgroundError, error, {
              name,
              cgroupPath,
              phase: 'exit-cleanup',
            }),
          )
        }
        child.unref()
        return { name, pid: child.pid, status: 'started' as const }
      } catch (error) {
        try {
          if (child) {
            child.kill()
            if (spawned && !exited) await waitForChildExit(child, exitPromise)
          }
          await cleanupOnce()
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            'heavy workload 启动失败且 claim 清理失败',
            { cause: error },
          )
        }
        throw error
      }
    },

    async list() {
      return readHeavyWorkloadStats(options.heavyRoot())
    },

    async stop(name) {
      const cgroupPath = join(options.heavyRoot(), name)
      try {
        await readFile(join(cgroupPath, 'cgroup.procs'), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error(`heavy workload "${name}" 不存在`)
        }
        throw error
      }
      await writeFile(join(cgroupPath, 'cgroup.kill'), '1')
      const cleanup = workloadCleanups.get(cgroupPath)
      if (cleanup) {
        await cleanup()
        return
      }
      const cleared = await waitForEmpty(cgroupPath, POPULATED_TIMEOUT_MS)
      if (!cleared) {
        throw new Error(`heavy workload "${name}" 进程未在 ${POPULATED_TIMEOUT_MS}ms 内退出`)
      }
      try {
        await removeWorkloadDir(cgroupPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    },
  }
}

async function ensureHeavyRootReady(heavyRoot: string): Promise<void> {
  try {
    await readFile(join(heavyRoot, 'cgroup.controllers'), 'utf8')
  } catch {
    throw new Error('heavy cgroup 未初始化，请重启 daemon')
  }
  const subtree = await readFile(join(heavyRoot, 'cgroup.subtree_control'), 'utf8').catch(() => '')
  if (!subtree.trim()) throw new Error('heavy cgroup 缺少 subtree_control，请重启 daemon')
  for (const file of ['cpu.max', 'memory.high', 'memory.max', 'pids.max']) {
    await readFile(join(heavyRoot, file), 'utf8').catch(() => {
      throw new Error(`heavy cgroup 缺少 ${file}，请重启 daemon`)
    })
  }
}

async function claimWorkload(cgroupPath: string, name: string): Promise<void> {
  try {
    await mkdir(cgroupPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const procs = await readFile(join(cgroupPath, 'cgroup.procs'), 'utf8').catch(() => '')
    if (procs.trim()) throw new Error(`heavy workload "${name}" 已在运行中，先 stop 再重试`)
    throw new Error(`heavy workload "${name}" 目录已存在但无活进程，请先 heavy stop ${name} 清理`)
  }
}

async function waitPopulatedZero(cgroupPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const events = await readFile(join(cgroupPath, 'cgroup.events'), 'utf8')
      if (/^populated\s+0$/m.test(events)) return true
    } catch {
      return true
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  return false
}

async function cleanupWorkloadClaim(
  cgroupPath: string,
  waitForEmpty: (path: string, timeoutMs: number) => Promise<boolean>,
  removeWorkloadDir: (path: string) => Promise<void>,
): Promise<void> {
  const cleared = await waitForEmpty(cgroupPath, POPULATED_TIMEOUT_MS)
  if (!cleared) {
    throw new Error(`heavy workload claim 未在 ${POPULATED_TIMEOUT_MS}ms 内清空`)
  }
  try {
    await removeWorkloadDir(cgroupPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function assertExecutable(command: string | undefined): Promise<void> {
  if (!command) throw new Error('heavy workload 命令不能为空')
  const candidates = command.includes('/')
    ? [resolve(command)]
    : (process.env.PATH ?? '')
        .split(delimiter)
        .filter(Boolean)
        .map((path) => join(path, command))
  for (const candidate of candidates) {
    try {
      await access(candidate, 1)
      return
    } catch {
      // Continue searching the remaining PATH entries.
    }
  }
  throw new Error(`heavy workload 命令不可执行: ${command}`)
}

function waitForLauncherReady(child: ChildProcess): Promise<void> {
  const readiness = child.stdio?.[3]
  if (!readiness) throw new Error('heavy launcher readiness pipe 不可用')
  return new Promise((resolveReady, reject) => {
    const chunks: Buffer[] = []
    const onData = (chunk: Buffer | string) => chunks.push(Buffer.from(chunk))
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const onEnd = () => {
      cleanup()
      const value = Buffer.concat(chunks).toString('utf8')
      if (value === HEAVY_LAUNCH_READY) resolveReady()
      else reject(new Error(`heavy launcher readiness 无效: ${JSON.stringify(value)}`))
    }
    const cleanup = () => {
      readiness.off('data', onData)
      readiness.off('error', onError)
      readiness.off('end', onEnd)
    }
    readiness.on('data', onData)
    readiness.once('error', onError)
    readiness.once('end', onEnd)
  })
}

async function waitForChildExit(child: ChildProcess, exitPromise: Promise<void>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  let timeout: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      exitPromise,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`heavy child 未在 ${POPULATED_TIMEOUT_MS}ms 内退出`)),
          POPULATED_TIMEOUT_MS,
        )
      }),
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

function waitForSpawn(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    if (child.pid === undefined) {
      reject(new Error('heavy child PID 不可用'))
      return
    }
    const onSpawn = () => {
      child.off('error', onError)
      resolve()
    }
    const onError = (error: Error) => {
      child.off('spawn', onSpawn)
      reject(error)
    }
    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
}

function safelyReportBackgroundError(
  reporter: (error: unknown, context: Record<string, unknown>) => void,
  error: unknown,
  context: Record<string, unknown>,
): void {
  try {
    reporter(error, context)
  } catch (reportError) {
    defaultBackgroundErrorReporter(reportError, {
      ...context,
      phase: 'exit-cleanup-reporter',
      cleanupError: error instanceof Error ? error.message : String(error),
    })
  }
}

function defaultBackgroundErrorReporter(error: unknown, context: Record<string, unknown>): void {
  console.error('[heavy-operations] background cleanup failed', {
    ...context,
    error,
  })
}
