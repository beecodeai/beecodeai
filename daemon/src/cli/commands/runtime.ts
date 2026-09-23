/**
 * runtime 子命令组 — Runtime 管理
 *
 * beecodeai runtime list-models --runtime-type <type>
 */

import type { Command } from 'commander'
import type { RuntimeInfoOut } from '../../schemas/wire-outbound/daemon'
import { pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'

export const RUNTIME_INFO_FIELDS = [
  'type',
  'name',
  'availability',
  'version',
  'unavailableReason',
] as const

export function registerRuntimeCommands(program: Command, services: CliCommandServices): void {
  const { daemonApiCall, output, withErrorHandling } = services
  const rt = addPublicCommand(program, 'runtime')

  rt.command('info')
    .description('列出本机 Runtime 安装、版本与可用性')
    .action(
      withErrorHandling(async () => {
        const result = await daemonApiCall('daemon/runtime/runtimeInfo')
        output(result, (data) => {
          const { items } = data as { items: RuntimeInfoOut[] }
          return { items: pickList(items, RUNTIME_INFO_FIELDS) }
        })
      }),
    )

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
