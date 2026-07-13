/**
 * heavy 子命令 — 管理 heavy workload（不受 session cgroup 限额限制的重负载进程）
 *
 * beecodeai heavy <name> -- <cmd>      启动（同名已存在则拒绝）
 * beecodeai heavy ls                   列出所有
 * beecodeai heavy stop <name>          停止
 */

import type { Command } from 'commander'
import {
  claimAndOccupyWorkloadDir,
  getCurrentCgroupPath,
  getHeavyRoot,
  listWorkloads,
  NAME_RE,
  resolveDelegatedRoot,
  runInWorkload,
  stopWorkload,
} from './heavy-helpers'

export function registerHeavyCommands(program: Command): void {
  const heavyCmd = program
    .command('heavy')
    .description('管理 heavy workload（不受 session cgroup 限额限制）')

  // ── heavy <name> -- <cmd> (default) ─────────────────────────────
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
        const originalCgroupPath = getCurrentCgroupPath()

        const cgroupPath = await claimAndOccupyWorkloadDir(heavyRoot, name)
        process.exit(await runInWorkload(cgroupPath, originalCgroupPath, cmdArgs))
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
        const lines = await listWorkloads(heavyRoot)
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
        if (!NAME_RE.test(name)) {
          console.error('名称格式无效：需 1-63 字符，[a-z][a-z0-9_-]*')
          process.exit(1)
        }

        const delegatedRoot = resolveDelegatedRoot()
        const heavyRoot = getHeavyRoot(delegatedRoot)
        await stopWorkload(heavyRoot, name)
        console.log(`heavy workload "${name}" 已停止`)
      } catch (err) {
        console.error(`heavy stop failed: ${err instanceof Error ? err.message : err}`)
        process.exit(1)
      }
    })
}
