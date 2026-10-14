/** Agent CLI heavy commands. All cgroup ownership stays in the local Daemon. */

import type { Command } from 'commander'
import { HEAVY_NAME_RE } from '../../services/heavy-name'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, invalidParams } from '../runtime-services'

export function registerHeavyCommands(program: Command, services: CliCommandServices): void {
  const { daemonApiCall, output, runtime, withErrorHandling } = services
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
          throw invalidParams('名称格式无效：需 1-63 字符，[a-z][a-z0-9_-]*')
        const separator = runtime.argv.indexOf('--')
        const argv = separator < 0 ? [] : runtime.argv.slice(separator + 1)
        if (argv.length === 0)
          throw invalidParams('缺少命令：beecodeai heavy <name> -- <cmd> [args...]')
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
        output(result)
      }),
    )

  heavy
    .command('ls')
    .description('列出所有 heavy workload')
    .action(
      withErrorHandling(async () => {
        const result = await daemonApiCall('daemon/heavy/list')
        output(result)
      }),
    )

  heavy
    .command('stop <name>')
    .description('停止 heavy workload')
    .action(
      withErrorHandling(async (name: string) => {
        const result = await daemonApiCall('daemon/heavy/stop', { name })
        output(result)
      }),
    )
}
