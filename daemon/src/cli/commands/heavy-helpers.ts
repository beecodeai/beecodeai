/**
 * heavy 子命令 — 纯函数和 cgroup 操作
 *
 * 从 heavy.ts 拆分，避免单文件超 300 行。
 */

import { readFileSync } from 'node:fs'
import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** name 格式：1-63 字符，[a-z][a-z0-9_-]* */
export const NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/

/** heavy cgroup 的 populated 轮询超时（ms） */
export const POPULATED_TIMEOUT_MS = 30_000

/**
 * 从 /proc/self/cgroup 解析 daemon delegated root 路径。
 *
 * cgroup 行格式: 0::/system.slice/beecodeai-daemon-v4.service/session-xxx
 * 返回: /sys/fs/cgroup/system.slice/beecodeai-daemon-v4.service
 */
export function resolveDelegatedRoot(): string {
  const cgroupLine = readFileSync('/proc/self/cgroup', 'utf-8').trim()
  const match = cgroupLine.match(/^0::(.+)\/session-[^/]+$/)
  if (!match) {
    throw new Error(`无法解析 cgroup 路径: ${cgroupLine}`)
  }
  return join('/sys/fs/cgroup', match[1])
}

/** heavy root = delegatedRoot/heavy */
export function getHeavyRoot(delegatedRoot: string): string {
  return join(delegatedRoot, 'heavy')
}

/**
 * 从 /proc/self/cgroup 提取当前 cgroup 路径。
 */
export function getCurrentCgroupPath(): string {
  const line = readFileSync('/proc/self/cgroup', 'utf-8').trim()
  const match = line.match(/^0::(.+)$/)
  if (!match) throw new Error(`无法解析 cgroup 路径: ${line}`)
  return join('/sys/fs/cgroup', match[1])
}

/** 检查 cgroup 目录是否仍有活进程 */
export async function hasLiveProcesses(cgroupPath: string): Promise<boolean> {
  try {
    const procs = await readFile(join(cgroupPath, 'cgroup.procs'), 'utf-8')
    return procs.trim().length > 0
  } catch {
    return false
  }
}

/**
 * 等待 cgroup populated 变为 0（进程已全部退出）。
 * 超时后仍返回 false。
 */
export async function waitPopulatedZero(cgroupPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const events = await readFile(join(cgroupPath, 'cgroup.events'), 'utf-8')
      if (/^populated\s+0$/m.test(events)) return true
    } catch {
      return true
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

/**
 * 验证 heavy root 由 ResourceGuard 完整初始化（有 subtree_control + 控制文件）。
 * 不满足则 fail-fast，CLI 不自建未配置的 root。
 */
export async function ensureHeavyRootReady(heavyRoot: string): Promise<void> {
  // 检查目录存在
  try {
    await readFile(join(heavyRoot, 'cgroup.controllers'), 'utf-8')
  } catch {
    throw new Error(`heavy/ cgroup 未初始化，请重启 daemon（beecodeai daemon restart）`)
  }

  // 检查 subtree_control 是否启用
  const subCtrl = await readFile(join(heavyRoot, 'cgroup.subtree_control'), 'utf-8').catch(() => '')
  if (!subCtrl.trim()) {
    throw new Error(`heavy/ cgroup 未完整初始化（缺少 subtree_control），请重启 daemon`)
  }

  // 验证配额控制文件存在（ResourceGuard 已写入 80% 限额）
  for (const file of ['cpu.max', 'memory.high', 'memory.max', 'pids.max']) {
    try {
      await readFile(join(heavyRoot, file), 'utf-8')
    } catch {
      throw new Error(`heavy/ cgroup 缺少 ${file}，请重启 daemon`)
    }
  }
}

/**
 * 原子 claim + occupy workload 目录。
 * mkdir 后立即写入当前 PID，杜绝 mkdir→写 PID 之间的并发窗口。
 * 返回 cgroupPath；已存在且有活进程则抛错。
 */
export async function claimAndOccupyWorkloadDir(heavyRoot: string, name: string): Promise<string> {
  await ensureHeavyRootReady(heavyRoot)

  const cgroupPath = join(heavyRoot, name)
  const pid = String(process.pid)

  // Step 1: 非递归 mkdir 作为原子 claim
  try {
    await mkdir(cgroupPath)
    // Step 2: 立即写入 PID（与 mkdir 同 async tick，消除并发窗口）
    await writeFile(join(cgroupPath, 'cgroup.procs'), pid)
    return cgroupPath
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }

  // EEXIST → 检查是否有活进程
  if (await hasLiveProcesses(cgroupPath)) {
    throw new Error(`heavy workload "${name}" 已在运行中，先 stop 再重试`)
  }

  // 无活进程 → 尝试清理 stale 目录
  try {
    await rmdir(cgroupPath)
  } catch {
    throw new Error(`heavy workload "${name}" 目录残留且无法清理，请手动检查`)
  }

  // 清理后重试：mkdir + occupy
  try {
    await mkdir(cgroupPath)
    await writeFile(join(cgroupPath, 'cgroup.procs'), pid)
    return cgroupPath
  } catch {
    throw new Error(`heavy workload "${name}" 创建失败（并发冲突）`)
  }
}

/**
 * 将当前进程迁入 workload cgroup，然后 spawn + exec 命令后清理。
 * 返回 exit code。
 */
export async function runInWorkload(
  cgroupPath: string,
  originalCgroupPath: string,
  cmdArgs: string[],
): Promise<number> {
  const pid = String(process.pid)

  const [cmd, ...args] = cmdArgs
  const { spawn } = await import('node:child_process')

  return new Promise<number>((resolve) => {
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      env: process.env,
    })

    child.on('error', async (err) => {
      console.error(`[heavy] spawn failed: ${err.message}`)
      // 迁回原 cgroup 并清理
      try {
        await writeFile(join(originalCgroupPath, 'cgroup.procs'), pid)
      } catch {
        /* best-effort */
      }
      await cleanupWorkloadDir(cgroupPath)
      resolve(1)
    })

    child.on('exit', async (code, signal) => {
      // 迁回原 session cgroup，释放 heavy/<name> 的 populated 计数
      try {
        await writeFile(join(originalCgroupPath, 'cgroup.procs'), pid)
      } catch {
        /* best-effort */
      }

      await cleanupWorkloadDir(cgroupPath)

      if (signal) {
        console.error(`[heavy] terminated by ${signal}`)
        resolve(128 + 15)
      } else {
        resolve(code ?? 0)
      }
    })
  })
}

/** 等待 populated=0 后 rmdir */
async function cleanupWorkloadDir(cgroupPath: string): Promise<void> {
  const cleared = await waitPopulatedZero(cgroupPath, POPULATED_TIMEOUT_MS)
  if (cleared) {
    await rmdir(cgroupPath).catch(() => {
      /* best-effort */
    })
  }
}

/**
 * kill workload 并清理。
 * cgroup.kill 写入失败在 cgroup v2 是错误，必须暴露。
 */
export async function stopWorkload(heavyRoot: string, name: string): Promise<void> {
  const cgroupPath = join(heavyRoot, name)

  // 检查是否存在
  try {
    await readFile(join(cgroupPath, 'cgroup.procs'), 'utf-8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`heavy workload "${name}" 不存在`)
    }
    throw e
  }

  // kill — cgroup v2 必须成功
  await writeFile(join(cgroupPath, 'cgroup.kill'), '1')

  // 等待 populated → 0
  const cleared = await waitPopulatedZero(cgroupPath, POPULATED_TIMEOUT_MS)

  // rmdir
  try {
    await rmdir(cgroupPath)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    // 非 ENOENT 错误不忽略
    throw new Error(`清理 cgroup 目录失败: ${code}`)
  }

  if (!cleared) {
    throw new Error(`heavy workload "${name}" 进程未在 ${POPULATED_TIMEOUT_MS}ms 内退出`)
  }
}

/**
 * 列出所有 workload 及其状态。
 * 返回 Markdown 行数组。
 */
export async function listWorkloads(heavyRoot: string): Promise<string[]> {
  const lines: string[] = []

  let entries: string[]
  try {
    const { readdir } = await import('node:fs/promises')
    entries = await readdir(heavyRoot)
  } catch {
    return lines
  }

  for (const name of entries.sort()) {
    const cgroupPath = join(heavyRoot, name)
    try {
      const isAlive = await hasLiveProcesses(cgroupPath)
      const pid = (() => {
        try {
          return (
            readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf-8').trim().split('\n')[0] || '-'
          )
        } catch {
          return '-'
        }
      })()
      const memRaw = await readFile(join(cgroupPath, 'memory.current'), 'utf-8').catch(() => '0')
      const memBytes = parseInt(memRaw.trim(), 10) || 0
      const memStr = formatMemBytes(memBytes)

      if (isAlive) {
        lines.push(`* ${name} — PID ${pid}, 内存 ${memStr}`)
      } else {
        lines.push(`* ${name} — *已停止*（残留目录，下次 start 自动清理）`)
      }
    } catch {
      // 目录读取失败 → 跳过
    }
  }

  return lines
}

/** 格式化内存字节为人类可读字符串 */
export function formatMemBytes(bytes: number): string {
  if (bytes > 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}G`
  if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)}M`
  return `${(bytes / 1024).toFixed(0)}K`
}
