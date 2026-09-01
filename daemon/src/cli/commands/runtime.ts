/**
 * runtime 子命令组 — Runtime 管理
 *
 * beecodeai runtime list-models --runtime-type <type>
 */

import type { Command } from 'commander'
import { formatTable } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'

const MODEL_LIST_COLUMNS = [
  { header: 'VALUE', key: 'value', format: (v: unknown) => (v ? String(v) : '(默认)') },
  { header: 'NAME', key: 'displayName' },
  { header: 'DESCRIPTION', key: 'description', format: (v: unknown) => String(v ?? '') },
]

export function registerRuntimeCommands(program: Command, services: CliCommandServices): void {
  const { daemonApiCall, output, withErrorHandling, write } = services
  const rt = addPublicCommand(program, 'runtime')

  rt.command('info')
    .description('列出本机 Runtime 安装、版本与可用性')
    .action(
      withErrorHandling(async () => {
        const result = await daemonApiCall('daemon/runtime/runtimeInfo')
        output(result, (data) =>
          formatTable(
            data as Record<string, unknown>[],
            [
              { header: 'TYPE', key: 'type' },
              { header: 'NAME', key: 'name' },
              { header: 'REGISTERED', key: 'registered' },
              { header: 'VERSION', key: 'version' },
            ],
            write,
          ),
        )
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
        output(result, (data) => {
          const d = (data as { builtinModels: Record<string, unknown> }).builtinModels
          if (!d.supported) {
            write(`Runtime "${opts.runtimeType}" 不支持内置模型`)
            return
          }
          if (!d.loggedIn) {
            write(`Runtime "${opts.runtimeType}" 未登录，请先登录后使用内置模型`)
            return
          }
          const models = d.items as Record<string, unknown>[]
          if (models.length === 0) {
            write(String(d.emptyMessage || '(无模型)'))
            return
          }
          formatTable(models, MODEL_LIST_COLUMNS, write)
        })
      }),
    )
}
