/** Agent CLI heavy commands. All cgroup ownership stays in the local Daemon. */

import type { Command } from 'commander'
import { HEAVY_NAME_RE } from '../../services/heavy-name'
import { formatMemBytes } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'

export function registerHeavyCommands(program: Command, services: CliCommandServices): void {
  const { daemonApiCall, output, runtime, withErrorHandling, write } = services
  const heavy = addPublicCommand(program, 'heavy')

  heavy
    .command('start', { isDefault: true })
    .description('启动 heavy workload（默认命令）')
    .argument('<name>', 'workload 名称（1-63 字符，[a-z][a-z0-9_-]*）')
    .allowUnknownOption()
    .allowExcessArguments()
    .action(
      withErrorHandling(async (name: string) => {
        if (!HEAVY_NAME_RE.test(name))
          throw new Error('名称格式无效：需 1-63 字符，[a-z][a-z0-9_-]*')
        const separator = runtime.argv.indexOf('--')
        const argv = separator < 0 ? [] : runtime.argv.slice(separator + 1)
        if (argv.length === 0)
          throw new Error('缺少命令：beecodeai heavy <name> -- <cmd> [args...]')
        const env = Object.fromEntries(
          Object.entries(runtime.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        )
        const result = await daemonApiCall('daemon/heavy/start', {
          name,
          argv,
          cwd: runtime.cwd,
          env,
        })
        output(result, (data) => {
          const started = data as { name: string; pid: number }
          write(`heavy workload "${started.name}" 已启动 (PID ${started.pid})`)
        })
      }),
    )

  heavy
    .command('ls')
    .description('列出所有 heavy workload')
    .action(
      withErrorHandling(async () => {
        const result = await daemonApiCall('daemon/heavy/list')
        output(result, (data) => {
          const workloads = (data as { workloads: HeavyWorkload[] }).workloads
          if (workloads.length === 0) write('(无 heavy workload)')
          for (const workload of workloads) {
            write(
              `* ${workload.name} — ${workload.alive ? `PID count ${workload.pidsCurrent}` : '已停止'}, 内存 ${formatMemBytes(workload.memory.currentBytes)}`,
            )
          }
        })
      }),
    )

  heavy
    .command('stop <name>')
    .description('停止 heavy workload')
    .action(
      withErrorHandling(async (name: string) => {
        const result = await daemonApiCall('daemon/heavy/stop', { name })
        output(result, () => write(`heavy workload "${name}" 已停止`))
      }),
    )
}

interface HeavyWorkload {
  name: string
  alive: boolean
  pidsCurrent: number
  memory: { currentBytes: number }
}
