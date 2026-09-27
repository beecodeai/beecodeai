/**
 * runtime 子命令组 — Runtime 管理
 *
 * beecodeai runtime list-models --runtime-type <type>
 */

import type { Command } from 'commander'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'

export function registerRuntimeCommands(program: Command, services: CliCommandServices): void {
  const { daemonApiCall, output, withErrorHandling } = services
  const rt = addPublicCommand(program, 'runtime')

  // runtime list-models
  rt.command('list-models')
    .description('列出 Runtime 内置模型')
    .requiredOption(
      '--runtime-type <type>',
      'Runtime 类型（claude | codebuddy | kimicode | opencode）',
    )
    .action(
      withErrorHandling(async (opts: { runtimeType: string }) => {
        const result = await daemonApiCall('daemon/agent/modelOptions', {
          runtimeType: opts.runtimeType,
        })
        output(result)
      }),
    )
}
