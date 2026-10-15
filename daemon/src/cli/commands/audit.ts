import type { Command } from 'commander'
import { pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, invalidParams, parsePositiveId } from '../runtime-services'

const AUDIT_LIST_FIELDS = [
  'id',
  'createdAt',
  'actorType',
  'actorUserId',
  'actorAgentId',
  'actorTaskId',
  'actorName',
  'action',
  'targetType',
  'targetId',
  'targetName',
  'outcome',
  'errorCode',
  'errorMessage',
  'sourceIp',
  'before',
  'after',
  'requestId',
] as const

function parseNonNegativeInteger(value: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0)
    throw invalidParams('参数必须是大于等于 0 的整数')
  return parsed
}

function parseLimit(value: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 200)
    throw invalidParams('--limit 必须是 1 到 200 之间的整数')
  return parsed
}

function parseOutcome(value: string): 'success' | 'failure' {
  if (value !== 'success' && value !== 'failure')
    throw invalidParams('--outcome 必须是 success 或 failure')
  return value
}

interface AuditListOptions {
  actorUserId?: number
  actorAgentId?: number
  action?: string
  targetType?: string
  targetId?: string
  outcome?: 'success' | 'failure'
  from?: number
  to?: number
  limit?: number
  cursor?: string
}

export function registerAuditCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling } = services
  const audit = addPublicCommand(program, 'audit')

  audit
    .command('list')
    .description('查询审计日志（仅超管）')
    .option('--actor-user-id <n>', '按操作人 user id', parsePositiveId)
    .option('--actor-agent-id <n>', '按智能体 id', parsePositiveId)
    .option('--action <action>', '按动作（RPC method）精确匹配')
    .option('--target-type <type>', '按对象类型')
    .option('--target-id <id>', '按对象 id')
    .option('--outcome <outcome>', '按结果 success|failure', parseOutcome)
    .option('--from <epoch-ms>', '起始时间（含）', parseNonNegativeInteger)
    .option('--to <epoch-ms>', '结束时间（不含）', parseNonNegativeInteger)
    .option('--limit <n>', '每页条数，默认 50，上限 200', parseLimit)
    .option('--cursor <cursor>', '翻页游标')
    .action(
      withErrorHandling(async (opts: AuditListOptions) => {
        const params: Record<string, unknown> = {}
        if (opts.actorUserId !== undefined) params.actorUserId = opts.actorUserId
        if (opts.actorAgentId !== undefined) params.actorAgentId = opts.actorAgentId
        if (opts.action !== undefined) params.action = opts.action
        if (opts.targetType !== undefined) params.targetType = opts.targetType
        if (opts.targetId !== undefined) params.targetId = opts.targetId
        if (opts.outcome !== undefined) params.outcome = opts.outcome
        if (opts.from !== undefined) params.from = opts.from
        if (opts.to !== undefined) params.to = opts.to
        if (opts.limit !== undefined) params.limit = opts.limit
        if (opts.cursor !== undefined) params.cursor = opts.cursor
        const result = await serverApiCall('audit/list', params)
        output(result, (data) => {
          const envelope = data as {
            items: Array<Record<string, unknown>>
            nextCursor: string | null
            hasMore: boolean
            total: number | null
          }
          return {
            items: pickList(envelope.items, AUDIT_LIST_FIELDS),
            nextCursor: envelope.nextCursor,
            hasMore: envelope.hasMore,
            total: envelope.total,
          }
        })
      }),
    )
}
