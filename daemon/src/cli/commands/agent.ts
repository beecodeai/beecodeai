/**
 * agent 子命令组 — Agent 管理
 *
 * beecodeai agent list
 * beecodeai agent get --id <id>
 * beecodeai agent create --name <name> --computer-id <id> --runtime-type <type> [--provider-id <id>] [--builtin-model <model>] [--model-id <id>] [--model-api <api>] [--reasoning-effort <effort>] [--tools-mode <mode>] [--description <desc>] [--order <n>]
 * beecodeai agent update --id <id> [--name <name>] [--provider-id <id>] [--builtin-model <model>] [--model-id <id>] [--model-api <api>] [--reasoning-effort <effort>] [--tools-mode <mode>] [--description <desc>] [--order <n>]
 *
 * 默认输出 Server 返回的 Agent 行全部字段（不投影）。
 */

import type { Command } from 'commander'
import { addPublicCommand } from '../public-command-metadata'
import {
  type CliCommandServices,
  parsePositiveId,
  parseRuntimeType,
  runtimeTypeOptionHelp,
} from '../runtime-services'

export function registerAgentCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling } = services
  const agent = addPublicCommand(program, 'agent')

  // agent list
  agent
    .command('list')
    .description('列出 Agents')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('agent/list')
        output(result)
      }),
    )

  // agent get
  agent
    .command('get')
    .description('获取 Agent 详情')
    .requiredOption('--id <id>', 'Agent ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('agent/get', { id: opts.id })
        output(result)
      }),
    )

  // agent create
  agent
    .command('create')
    .description('创建 Agent')
    .requiredOption('--name <name>', 'Agent 名称')
    .requiredOption('--computer-id <id>', '所属 Computer ID', parsePositiveId)
    .requiredOption('--runtime-type <type>', runtimeTypeOptionHelp(), parseRuntimeType)
    .option('--provider-id <id>', '模型供应商 ID', parsePositiveId)
    .option('--builtin-model <model>', 'Runtime 内置模型名称')
    .option('--model-id <id>', 'Provider 模型 ID')
    .option('--model-api <api>', '模型 API（须为 Provider 支持的协议）')
    .option('--reasoning-effort <effort>', '推理强度')
    .option(
      '--tools-mode <mode>',
      '工具呈现模式（deepseekharness: native | ptc；pi: native | codemode）',
    )
    .option(
      '--context-compaction-percent <n>',
      '上下文压缩阈值（30–90；不填按接入器默认；部分 runtime 引擎上限低于 90，会话按上限收口；agent get 返回配置值/null）',
    )
    .option('--description <desc>', '描述')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: {
          name: string
          computerId: number
          runtimeType: string
          providerId?: number
          builtinModel?: string
          modelId?: string
          modelApi?: string
          reasoningEffort?: string
          toolsMode?: string
          contextCompactionPercent?: string
          description?: string
          order?: string
        }) => {
          const params: Record<string, unknown> = {
            name: opts.name,
            computerId: opts.computerId,
            runtimeType: opts.runtimeType,
          }
          if (opts.providerId !== undefined) params.providerId = opts.providerId
          if (opts.builtinModel !== undefined) params.builtinModel = opts.builtinModel
          if (opts.modelId !== undefined) params.modelId = opts.modelId
          if (opts.modelApi !== undefined) params.modelApi = opts.modelApi
          if (opts.reasoningEffort !== undefined) params.reasoningEffort = opts.reasoningEffort
          if (opts.toolsMode !== undefined) params.toolsMode = opts.toolsMode
          if (opts.contextCompactionPercent !== undefined)
            params.contextCompactionPercent = parseInt(opts.contextCompactionPercent, 10)
          if (opts.description !== undefined) params.description = opts.description
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('agent/create', params)
          output(result)
        },
      ),
    )

  // agent update
  agent
    .command('update')
    .description('更新 Agent')
    .requiredOption('--id <id>', 'Agent ID', parsePositiveId)
    .option('--name <name>', '名称')
    .option('--provider-id <id>', '模型供应商 ID', parsePositiveId)
    .option('--builtin-model <model>', 'Runtime 内置模型名称')
    .option('--model-id <id>', 'Provider 模型 ID')
    .option('--model-api <api>', '模型 API（须为 Provider 支持的协议）')
    .option('--reasoning-effort <effort>', '推理强度')
    .option(
      '--tools-mode <mode>',
      '工具呈现模式（deepseekharness: native | ptc；pi: native | codemode）',
    )
    .option(
      '--context-compaction-percent <n>',
      '上下文压缩阈值（30–90；不填按接入器默认；部分 runtime 引擎上限低于 90，会话按上限收口；agent get 返回配置值/null）',
    )
    .option('--description <desc>', '描述')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: {
          id: number
          name?: string
          providerId?: number
          builtinModel?: string
          modelId?: string
          modelApi?: string
          reasoningEffort?: string
          toolsMode?: string
          contextCompactionPercent?: string
          description?: string
          order?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.providerId !== undefined) params.providerId = opts.providerId
          if (opts.builtinModel !== undefined) params.builtinModel = opts.builtinModel
          if (opts.modelId !== undefined) params.modelId = opts.modelId
          if (opts.modelApi !== undefined) params.modelApi = opts.modelApi
          if (opts.reasoningEffort !== undefined) params.reasoningEffort = opts.reasoningEffort
          if (opts.toolsMode !== undefined) params.toolsMode = opts.toolsMode
          if (opts.contextCompactionPercent !== undefined)
            params.contextCompactionPercent = parseInt(opts.contextCompactionPercent, 10)
          if (opts.description !== undefined) params.description = opts.description
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('agent/update', params)
          output(result)
        },
      ),
    )
}
