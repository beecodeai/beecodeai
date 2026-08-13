/**
 * agent 子命令组 — Agent 管理
 *
 * beecodeai agent list
 * beecodeai agent get --id <slug>
 * beecodeai agent create --id <slug> [--display-name <name>] [--provider-id <id>] [--builtin-model <model>] [--description <desc>] [--runtime-type <type>] [--message-delivery-script <script>] [--order <n>]
 * beecodeai agent update --id <slug> [--display-name <name>] [--provider-id <id>] [--builtin-model <model>] [--description <desc>] [--message-delivery-script <script>] [--order <n>]
 * beecodeai agent self-test --agent-id <slug>
 *
 * Agent 真实返回字段（来自 AgentWithPathsSchema + DB description 列）：
 * id, display_name, provider_id, description, deleted_at, created_at, updated_at
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import {
  daemonApiCall,
  output,
  requireSessionId,
  serverApiCall,
  withErrorHandling,
} from '../shared'

export const AGENT_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'NAME', key: 'display_name', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'PROVIDER', key: 'provider_id', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'UPDATED', key: 'updated_at', format: (v: unknown) => formatTimestamp(v) },
]

export const AGENT_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['display_name', '名称'],
  ['provider_id', 'Provider'],
  ['runtime_type', 'Runtime'],
  ['description', '描述'],
  ['created_at', '创建时间'],
  ['updated_at', '更新时间'],
]

export function registerAgentCommands(program: Command): void {
  const agent = program.command('agent').description('Agent 管理')

  // agent list
  agent
    .command('list')
    .description('列出 Agents')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('agent/list')
        output(result, (data) => {
          formatTable(data as Record<string, unknown>[], AGENT_LIST_COLUMNS)
        })
      }),
    )

  // agent get
  agent
    .command('get')
    .description('获取 Agent 详情')
    .requiredOption('--id <slug>', 'Agent ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await serverApiCall('agent/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, AGENT_DETAIL_FIELDS)
        })
      }),
    )

  // agent create
  agent
    .command('create')
    .description('创建 Agent')
    .requiredOption('--id <slug>', 'Agent ID（slug 格式）')
    .option('--display-name <name>', '显示名称')
    .option('--provider-id <id>', '模型供应商 ID')
    .option('--builtin-model <model>', 'Runtime 内置模型名称')
    .option('--description <desc>', '描述')
    .option('--runtime-type <type>', 'Runtime 类型（含 external）')
    .option('--message-delivery-script <script>', 'External Agent 消息投递脚本')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
          displayName?: string
          providerId?: string
          builtinModel?: string
          description?: string
          runtimeType?: string
          messageDeliveryScript?: string
          order?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.displayName !== undefined) params.display_name = opts.displayName
          if (opts.providerId !== undefined) params.provider_id = opts.providerId
          if (opts.builtinModel !== undefined) params.builtin_model = opts.builtinModel
          if (opts.description !== undefined) params.description = opts.description
          if (opts.runtimeType !== undefined) params.runtime_type = opts.runtimeType
          if (opts.messageDeliveryScript !== undefined) {
            params.message_delivery_script = opts.messageDeliveryScript
          }
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('agent/create', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, AGENT_DETAIL_FIELDS)
          })
        },
      ),
    )

  // agent update
  agent
    .command('update')
    .description('更新 Agent')
    .requiredOption('--id <slug>', 'Agent ID')
    .option('--display-name <name>', '显示名称')
    .option('--provider-id <id>', '模型供应商 ID')
    .option('--builtin-model <model>', 'Runtime 内置模型名称')
    .option('--description <desc>', '描述')
    .option('--message-delivery-script <script>', 'External Agent 消息投递脚本')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
          displayName?: string
          providerId?: string
          builtinModel?: string
          description?: string
          messageDeliveryScript?: string
          order?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.displayName !== undefined) params.display_name = opts.displayName
          if (opts.providerId !== undefined) params.provider_id = opts.providerId
          if (opts.builtinModel !== undefined) params.builtin_model = opts.builtinModel
          if (opts.description !== undefined) params.description = opts.description
          if (opts.messageDeliveryScript !== undefined) {
            params.message_delivery_script = opts.messageDeliveryScript
          }
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('agent/update', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, AGENT_DETAIL_FIELDS)
          })
        },
      ),
    )

  // agent self-test
  agent
    .command('self-test')
    .description('在本机 Daemon 测试 Agent 配置与执行材料')
    .requiredOption('--agent-id <slug>', 'Agent ID')
    .action(
      withErrorHandling(async (opts: { agentId: string }) => {
        const result = await daemonApiCall('daemon/runtime/agent-self-test', {
          session_id: requireSessionId(),
          agent_id: opts.agentId,
        })
        output(result, (data) => {
          const response = data as {
            agent_id: string
            results: Array<{
              protocol: string
              model: string | null
              status: 'success' | 'failed' | 'skipped'
              latency_ms: number
              reply?: string
              error?: { code: string; message: string; http_status?: number }
            }>
          }
          console.log(`Agent ${response.agent_id} 本机执行材料自检`)
          for (const item of response.results) {
            const target = `${item.protocol} / ${item.model ?? '未指定模型'}`
            const marker = item.status === 'success' ? '✅' : item.status === 'failed' ? '❌' : '⏭️'
            console.log(`${target}: ${marker} ${item.status} (${item.latency_ms}ms)`)
            if (item.reply) console.log(`回复: ${item.reply}`)
            if (item.error) console.log(`错误: ${item.error.code}: ${item.error.message}`)
          }
        })
      }),
    )
}
