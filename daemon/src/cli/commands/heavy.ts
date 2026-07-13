/**
 * heavy 子命令 — 管理 heavy workload（不受 session cgroup 限额限制的重负载进程）
 *
 * beecodeai heavy <name> -- <cmd>      启动（同名已存在则拒绝）
 * beecodeai heavy ls                   列出所有
 * beecodeai heavy stop <name>          停止
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Command } from 'commander'

/** name 格式：1-63 字符，[a-z][a-z0-9_-]* */
const NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/

/** heavy cgroup 的 populated 轮询超时（ms） */
const POPULATED_TIMEOUT_MS = 30_000

/**
 * 从 /proc/self/cgroup 解析 daemon delegated root 路径。
 *
 * cgroup 行格式: 0::/system.slice/beecodeai-daemon-v4.service/session-xxx
 * 返回: /sys/fs/cgroup/system.slice/beecodeai-daemon-v4.service
 */
function resolveDelegatedRoot(): string {
  const cgroupLine = readFileSync('/proc/self/cgroup', 'utf-8').trim()
  const match = cgroupLine.match(/^0::(.+)\/session-[^/]+$/)
  if (!match) {
    throw new Error(`无法解析 cgroup 路径: ${cgroupLine}`)
  }
  return join('/sys/fs/cgroup', match[1])
}

function getHeavyRoot(delegatedRoot: string): string {
  return join(delegatedRoot, 'heavy')
}

/**
 * 从 /proc/self/cgroup 提取当前 session cgroup 路径。
 * 用于子进程退出后将 wrapper 迁回 session cgroup 再清理。
 */
function getCurrentCgroupPath(): string {
  const line = readFileSync('/proc/self/cgroup', 'utf-8').trim()
  const match = line.match(/^0::(.+)$/)
  if (!match) throw new Error(`无法解析 cgroup 路径: ${line}`)
  return join('/sys/fs/cgroup', match[1])
}

/**
 * 等待 cgroup populated 变为 0（进程已全部退出）。
 * 超时后仍返回 false，调用方可放弃 rmdir。
 */
async function waitPopulatedZero(cgroupPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const events = await readFile(join(cgroupPath, 'cgroup.events'), 'utf-8')
      if (/^populated\s+0$/m.test(events)) return true
    } catch {
      // 文件不存在 → cgroup 已被删 → 视为已清空
      return true
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

/** 检查 cgroup 目录是否仍有活进程 */
async function hasLiveProcesses(cgroupPath: string): Promise<boolean> {
  try {
    const procs = await readFile(join(cgroupPath, 'cgroup.procs'), 'utf-8')
    return procs.trim().length > 0
  } catch {
    return false
  }
}

export function registerHeavyCommands(program: Command): void {
  const heavyCmd = program
    .command('heavy')
    .description('管理 heavy workload（不受 session cgroup 限额限制）')

  // ── heavy <name> -- <cmd> ──────────────────────────────────────
  heavyCmd
    .command('start', { isDefault: true })
    .description('启动 heavy workload（默认命令）')
    .argument('<name>', 'workload 名称（1-63 字符，[a-z][a-z0-9_-]*）')
    .allowUnknownOption()
    .allowExcessArguments()
    .action(async (name: string) => {
      try {
        if (!NAME_RE.test(name)) {
          console.error('名称格式无效：需 1-63 字符，[a-z][a-z0-9_-]*')
          process.exit(1)
        }

        // 从 process.argv 中解析 -- 之后的命令
        const dashDashIdx = process.argv.indexOf('--')
        if (dashDashIdx === -1) {
          console.error('缺少命令：beecodeai heavy <name> -- <cmd> [args...]')
          process.exit(1)
        }
        const cmdArgs = process.argv.slice(dashDashIdx + 1)
        if (cmdArgs.length === 0) {
          console.error('-- 之后缺少要执行的命令')
          process.exit(1)
        }

        const delegatedRoot = resolveDelegatedRoot()
        const heavyRoot = getHeavyRoot(delegatedRoot)
        const cgroupPath = join(heavyRoot, name)

        // 保存当前 session cgroup 路径（子进程退出后迁回此处再清理）
        const originalCgroupPath = getCurrentCgroupPath()

        // 确保 heavy/ 父目录存在
        try {
          await mkdir(heavyRoot)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        }

        // 原子 claim：非递归 mkdir，只有第一个调用者成功
        try {
          await mkdir(cgroupPath)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
            // 目录已存在 → 检查是否有活进程
            if (await hasLiveProcesses(cgroupPath)) {
              console.error(`heavy workload "${name}" 已在运行中，先 stop 再重试`)
              process.exit(1)
            }
            // 无活进程 → 尝试清理 stale 目录
            try {
              await rmdir(cgroupPath)
            } catch {
              console.error(`heavy workload "${name}" 目录残留且无法清理，请手动检查`)
              process.exit(1)
            }
            // 清理后重试 claim
            try {
              await mkdir(cgroupPath)
            } catch {
              console.error(`heavy workload "${name}" 创建失败（并发冲突）`)
              process.exit(1)
            }
          } else {
            throw e
          }
        }

        // 把当前进程移入 heavy cgroup
        const pid = String(process.pid)
        await writeFile(join(cgroupPath, 'cgroup.procs'), pid)

        // spawn 命令
        const [cmd, ...args] = cmdArgs
        const child = spawn(cmd, args, {
          stdio: 'inherit',
          env: process.env,
        })

        child.on('error', (err) => {
          console.error(`[heavy] spawn failed: ${err.message}`)
          process.exit(1)
        })

        child.on('exit', async (code, signal) => {
          // 迁回原 session cgroup，释放 heavy/<name> 的 populated 计数
          try {
            await writeFile(join(originalCgroupPath, 'cgroup.procs'), pid)
          } catch {
            // best-effort
          }

          // 等待 populated=0（此时子进程+ wrapper 都已退出 heavy/<name>）
          const cleared = await waitPopulatedZero(cgroupPath, POPULATED_TIMEOUT_MS)
          if (cleared) {
            await rmdir(cgroupPath).catch(() => {
              /* best-effort */
            })
          }

          if (signal) {
            console.error(`[heavy] "${name}" terminated by ${signal}`)
            process.exit(128 + 15)
          }
          process.exit(code ?? 0)
        })
      } catch (err) {
        console.error(`heavy start failed: ${err instanceof Error ? err.message : err}`)
        process.exit(1)
      }
    })

  // ── heavy ls ───────────────────────────────────────────────────
  heavyCmd
    .command('ls')
    .description('列出所有 heavy workload')
    .action(async () => {
      try {
        const delegatedRoot = resolveDelegatedRoot()
        const heavyRoot = getHeavyRoot(delegatedRoot)

        let entries: string[]
        try {
          const { readdir } = await import('node:fs/promises')
          entries = await readdir(heavyRoot)
        } catch {
          console.log('(无 heavy workload)')
          return
        }

        const lines: string[] = []
        for (const name of entries.sort()) {
          const cgroupPath = join(heavyRoot, name)
          try {
            const isAlive = await hasLiveProcesses(cgroupPath)
            const pid = (() => {
              try {
                return (
                  readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf-8').trim().split('\n')[0] ||
                  '-'
                )
              } catch {
                return '-'
              }
            })()
            const memRaw = await readFile(join(cgroupPath, 'memory.current'), 'utf-8').catch(
              () => '0',
            )
            const memBytes = parseInt(memRaw.trim(), 10) || 0
            const memStr =
              memBytes > 1024 * 1024 * 1024
                ? `${(memBytes / 1024 / 1024 / 1024).toFixed(1)}G`
                : memBytes > 1024 * 1024
                  ? `${(memBytes / 1024 / 1024).toFixed(0)}M`
                  : `${(memBytes / 1024).toFixed(0)}K`

            if (isAlive) {
              lines.push(`* ${name} — PID ${pid}, 内存 ${memStr}`)
            } else {
              lines.push(`* ${name} — *已停止*（残留目录，下次 start 自动清理）`)
            }
          } catch {
            // 目录读取失败 → 跳过
          }
        }

        if (lines.length === 0) {
          console.log('(无 heavy workload)')
        } else {
          for (const line of lines) console.log(line)
        }
      } catch (err) {
        console.error(`heavy ls failed: ${err instanceof Error ? err.message : err}`)
        process.exit(1)
      }
    })

  // ── heavy stop <name> ──────────────────────────────────────────
  heavyCmd
    .command('stop <name>')
    .description('停止 heavy workload')
    .action(async (name: string) => {
      try {
        // 先校验 name 格式，防止目录穿越
        if (!NAME_RE.test(name)) {
          console.error('名称格式无效：需 1-63 字符，[a-z][a-z0-9_-]*')
          process.exit(1)
        }

        const delegatedRoot = resolveDelegatedRoot()
        const heavyRoot = getHeavyRoot(delegatedRoot)
        const cgroupPath = join(heavyRoot, name)

        // 检查是否存在
        try {
          await readFile(join(cgroupPath, 'cgroup.procs'), 'utf-8')
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
            console.error(`heavy workload "${name}" 不存在`)
            process.exit(1)
          }
          throw e
        }

        // kill
        try {
          await writeFile(join(cgroupPath, 'cgroup.kill'), '1')
        } catch {
          // cgroup.kill 可能不存在（旧内核），best-effort
        }

        // 等待 populated → 0
        const cleared = await waitPopulatedZero(cgroupPath, POPULATED_TIMEOUT_MS)

        // rmdir
        try {
          await rmdir(cgroupPath)
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code
          if (code === 'ENOENT') {
            console.log(`heavy workload "${name}" 已停止`)
            return
          }
          console.error(`[heavy] rmdir failed: ${code}`)
        }

        if (cleared) {
          console.log(`heavy workload "${name}" 已停止`)
        } else {
          console.log(`heavy workload "${name}" 已发送终止信号（等待超时）`)
        }
      } catch (err) {
        console.error(`heavy stop failed: ${err instanceof Error ? err.message : err}`)
        process.exit(1)
      }
    })
}
