import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type HeavyWorkloadStats, readHeavyWorkloadStats } from '../resources/heavy-stats'

const POPULATED_TIMEOUT_MS = 30_000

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
  assignProcess?: (cgroupPath: string, pid: number) => Promise<void>
}): HeavyOperations {
  const spawn = options.spawn ?? nodeSpawn
  const waitForEmpty = options.waitPopulatedZero ?? waitPopulatedZero
  const removeWorkloadDir = options.removeWorkloadDir ?? ((path) => rmdir(path))
  const assignProcess =
    options.assignProcess ?? ((path, pid) => writeFile(join(path, 'cgroup.procs'), String(pid)))

  return {
    async start(name, argv) {
      const heavyRoot = options.heavyRoot()
      await ensureHeavyRootReady(heavyRoot)
      const cgroupPath = join(heavyRoot, name)
      await claimWorkload(cgroupPath, name)

      let child: ChildProcess | undefined
      try {
        const [command, ...args] = argv
        child = spawn(command, args, {
          detached: true,
          env: process.env,
          stdio: 'ignore',
        })
        let assigned = false
        let exited = false
        child.once('exit', () => {
          exited = true
          if (assigned) void cleanupExitedWorkload(cgroupPath, waitForEmpty, removeWorkloadDir)
        })
        await waitForSpawn(child)
        if (child.pid === undefined) throw new Error('heavy child PID 不可用')
        await assignProcess(cgroupPath, child.pid)
        assigned = true
        if (exited) void cleanupExitedWorkload(cgroupPath, waitForEmpty, removeWorkloadDir)
        child.unref()
        return { name, pid: child.pid, status: 'started' as const }
      } catch (error) {
        child?.kill()
        await removeWorkloadDir(cgroupPath).catch(() => undefined)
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

async function cleanupExitedWorkload(
  cgroupPath: string,
  waitForEmpty: (path: string, timeoutMs: number) => Promise<boolean>,
  removeWorkloadDir: (path: string) => Promise<void>,
): Promise<void> {
  if (await waitForEmpty(cgroupPath, POPULATED_TIMEOUT_MS)) {
    await removeWorkloadDir(cgroupPath).catch(() => undefined)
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
