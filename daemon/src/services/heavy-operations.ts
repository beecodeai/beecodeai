import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import {
  access,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { type HeavyWorkloadStats, readHeavyWorkloadStats } from '../resources/heavy-stats'
import { RpcError } from '../rpc'
import { buildHeavyEnvironment } from './heavy-environment'

const POPULATED_TIMEOUT_MS = 30_000
const EXEC_CONFIRM_TIMEOUT_MS = 5_000
const HEAVY_LAUNCH_READY = 'BEECODEAI_HEAVY_READY\n'
const HEAVY_LAUNCHER = '/bin/bash'
const HEAVY_LAUNCH_SCRIPT =
  'if ! printf "%s" "$$" > "$1"; then exit 70; fi; if ! printf "BEECODEAI_HEAVY_READY\\n" >&3; then exit 71; fi; exec 3>&-; shift; shopt -s execfail; if ! exec "$@"; then exit 72; fi'

type Spawn = typeof nodeSpawn

interface ExecutableTarget {
  path: string
  interpreter: string | null
}

export interface HeavyOperations {
  start(
    name: string,
    argv: string[],
    cwd: string,
    env: Record<string, string>,
  ): Promise<{ name: string; pid: number; status: 'started' }>
  list(): Promise<HeavyWorkloadStats[]>
  stop(name: string): Promise<void>
}

export function createHeavyOperations(options: {
  heavyRoot(): string
  spawn?: Spawn
  waitPopulatedZero?: (cgroupPath: string, timeoutMs: number) => Promise<boolean>
  removeWorkloadDir?: (cgroupPath: string) => Promise<void>
  reportBackgroundError?: (error: unknown, context: Record<string, unknown>) => void
  waitLauncherReady?: (
    child: ChildProcess,
    cgroupPath: string,
    executable: ExecutableTarget,
  ) => Promise<void>
}): HeavyOperations {
  const spawn = options.spawn ?? nodeSpawn
  const waitForEmpty = options.waitPopulatedZero ?? waitPopulatedZero
  const removeWorkloadDir = options.removeWorkloadDir ?? ((path) => rmdir(path))
  const workloadCleanups = new Map<string, () => Promise<void>>()
  const reportBackgroundError = options.reportBackgroundError ?? defaultBackgroundErrorReporter
  const waitLauncherReady = options.waitLauncherReady ?? waitForLauncherReady

  return {
    async start(name, argv, cwd, sourceEnv) {
      const cwdStat = await stat(cwd)
      if (!cwdStat.isDirectory()) throw new Error(`heavy workload cwd 不是目录: ${cwd}`)
      const env = buildHeavyEnvironment(sourceEnv)
      const [command] = argv
      const executable = await assertExecutable(command, cwd, env)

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
          // 只对进行中的 cleanup 去重；失败不缓存，stop 会在 cgroup.kill 后
          // 基于当前 cgroup 状态重新清理（与 login-environment 的 in-flight 约定一致）。
          cleanupPromise = cleanupWorkloadClaim(
            cgroupPath,
            waitForEmpty,
            removeWorkloadDir,
          ).finally(() => {
            if (workloadCleanups.get(cgroupPath) === cleanupOnce) {
              workloadCleanups.delete(cgroupPath)
            }
          })
        }
        return cleanupPromise
      }
      workloadCleanups.set(cgroupPath, cleanupOnce)

      try {
        child = spawn(
          HEAVY_LAUNCHER,
          [
            '-c',
            HEAVY_LAUNCH_SCRIPT,
            'beecodeai-heavy-launch',
            join(cgroupPath, 'cgroup.procs'),
            ...argv,
          ],
          {
            cwd,
            detached: true,
            env,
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
        await waitLauncherReady(child, cgroupPath, executable)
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
      await cleanupWorkloadClaim(cgroupPath, waitForEmpty, removeWorkloadDir)
    },
  }
}

async function ensureHeavyRootReady(heavyRoot: string): Promise<void> {
  try {
    await readFile(join(heavyRoot, 'cgroup.controllers'), 'utf8')
  } catch {
    throw new Error('heavy cgroup 未初始化，请重启接入器')
  }
  const subtree = await readFile(join(heavyRoot, 'cgroup.subtree_control'), 'utf8').catch(() => '')
  if (!subtree.trim()) throw new Error('heavy cgroup 缺少 subtree_control，请重启接入器')
  for (const file of ['cpu.max', 'memory.high', 'memory.max', 'pids.max']) {
    await readFile(join(heavyRoot, file), 'utf8').catch(() => {
      throw new Error(`heavy cgroup 缺少 ${file}，请重启接入器`)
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

async function assertExecutable(
  command: string | undefined,
  cwd: string,
  env: Readonly<Record<string, string>>,
): Promise<ExecutableTarget> {
  if (!command) throw new Error('heavy workload 命令不能为空')
  const candidates = command.includes('/')
    ? [resolve(cwd, command)]
    : env.PATH === undefined
      ? []
      : env.PATH.split(delimiter).map((path) => resolve(cwd, path, command))
  for (const candidate of candidates) {
    try {
      await access(candidate, 1)
      if (!(await stat(candidate)).isFile()) continue
      const handle = await open(candidate, 'r')
      try {
        const prefix = Buffer.alloc(256)
        const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0)
        const firstLine = prefix.subarray(0, bytesRead).toString('utf8').split('\n', 1)[0]
        if (firstLine?.startsWith('#!')) {
          const interpreter = firstLine.slice(2).trim().split(/\s+/, 1)[0]
          if (!interpreter) continue
          await access(interpreter, 1)
          if (!(await stat(interpreter)).isFile()) continue
          return { path: await realpath(candidate), interpreter: await realpath(interpreter) }
        }
      } finally {
        await handle.close()
      }
      return { path: await realpath(candidate), interpreter: null }
    } catch {
      // Continue searching the remaining PATH entries.
    }
  }
  // 命令不可执行是调用方输入问题，不是内部故障：给 InvalidParams，别被归成 500 Internal error。
  throw new RpcError('InvalidParams', `heavy workload exec 目标不可执行: ${command}`)
}

async function waitForLauncherReady(
  child: ChildProcess,
  _cgroupPath: string,
  executable: ExecutableTarget,
): Promise<void> {
  const readiness = child.stdio?.[3]
  if (!readiness) throw new Error('heavy launcher readiness pipe 不可用')
  await new Promise<void>((resolveReady, reject) => {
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
  await waitForLauncherExec(child, executable)
}

async function waitForLauncherExec(
  child: ChildProcess,
  executable: ExecutableTarget,
): Promise<void> {
  if (child.pid === undefined) throw new Error('heavy launcher PID 不可用')
  const deadline = Date.now() + EXEC_CONFIRM_TIMEOUT_MS
  const launcherExecutable = await realpath(HEAVY_LAUNCHER)
  while (Date.now() < deadline) {
    let commandLine: Buffer
    let runningExecutable: string
    try {
      commandLine = await readFile(`/proc/${child.pid}/cmdline`)
      runningExecutable = await readlink(`/proc/${child.pid}/exe`)
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        // 进程已退出：等退出码再判。无效程序也会秒退，不能只看进程消失就判成功。
        // 72 是 HEAVY_LAUNCH_SCRIPT 的 exec 失败专用码；其它退出码表示命令已执行过。
        await waitForProcessExit(child, EXEC_CONFIRM_TIMEOUT_MS)
        if (child.exitCode === 72) {
          throw new Error('heavy launcher exec 未成功：命令无法执行')
        }
        return
      }
      throw error
    }
    const argv = commandLine.toString('utf8').split('\0')
    const stillLauncher =
      argv[1] === '-c' && argv[2] === HEAVY_LAUNCH_SCRIPT && argv[3] === 'beecodeai-heavy-launch'
    if (executable.interpreter) {
      if (runningExecutable !== launcherExecutable) return
      if (executable.interpreter === launcherExecutable && !stillLauncher) return
    } else if (runningExecutable === executable.path) {
      return
    }
    await new Promise<void>((resolveTurn) => setImmediate(resolveTurn))
  }
  throw new Error(`heavy launcher exec 未在 ${EXEC_CONFIRM_TIMEOUT_MS}ms 内完成`)
}

async function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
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
