/**
 * runtime 子命令组 — Runtime 管理
 *
 * beecodeai runtime list-models --runtime-type <type>
 */

import type { Command } from 'commander'
import type { RuntimeInfoOut } from '../../schemas/wire-outbound/daemon'
import { formatTable } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'

/**
 * runtime info 表格列：直接回答"哪些能用、为什么不能用"。
 *
 * STATUS 用 daemon 的 `availability`（included && registered && version 可获取），
 * 不用 `registered`——后者只表示 adapter 注册成功，外部产品二进制缺失时仍可能为 true。
 */
export const RUNTIME_INFO_COLUMNS = [
  { header: 'TYPE', key: 'type' },
  { header: 'NAME', key: 'name' },
  {
    header: 'STATUS',
    key: 'availability',
    format: (v: unknown) => (v === 'available' ? '可用' : '不可用'),
  },
  { header: 'VERSION', key: 'version', format: (v: unknown) => (v ? String(v) : '未知') },
  {
    header: 'REASON',
    key: 'unavailableReason',
    format: (v: unknown) => (v ? String(v) : ''),
  },
]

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
        output(result, (data) => {
          // API 返回列表信封 { items: [...] }，先解包再渲染；
          // items 缺失/类型不对交给 formatTable fail-loud，不用 `?? []` 掩盖。
          const { items } = data as { items: RuntimeInfoOut[] }
          formatTable(items, RUNTIME_INFO_COLUMNS, write)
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
