/**
 * memory 子命令组 — 维护长期记忆
 *
 * beecodeai memory record --event <id> --source-text <text> (--scope user|team | --reinforce <id> | --forget <id>) --content <text> --background <text> --exposition <text>
 * beecodeai memory review <entryId> --accept | --reject
 * beecodeai memory list [--user <userId> | --team <teamId>] [--kind quote|reinforce|forgot|all] [--status <v>[,<v>...]|all] [--parent <entryId>] [--include-deleted]
 * beecodeai memory get <entryId>
 * beecodeai memory delete <entryId>
 * beecodeai memory restore <entryId>
 *
 * 所有命令统一走 services.output：默认 TOON，--json 输出全量结果。
 * 归属（user / team）与权限由 Server 按当前任务派生，CLI 不传 owner id。
 */

import type { Command } from 'commander'
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, invalidParams, parsePositiveId } from '../runtime-services'

type MemoryScope = 'user' | 'team'
type MemoryKind = 'quote' | 'reinforce' | 'forgot' | 'all'
type MemoryStatus = 'draft' | 'unverified' | 'verified' | 'forgotten' | 'active'

const MEMORY_SCOPE_VALUES: readonly MemoryScope[] = ['user', 'team']
const MEMORY_KIND_VALUES: readonly MemoryKind[] = ['quote', 'reinforce', 'forgot', 'all']
const MEMORY_STATUS_VALUES: readonly MemoryStatus[] = [
  'draft',
  'unverified',
  'verified',
  'forgotten',
  'active',
]

const MEMORY_MUTATION_FIELDS = ['id', 'kind', 'status'] as const
// review 额外披露本次 accept 为了腾容量自动淘汰的条目（evicted: [{id, content}]）与是否软删除。
const MEMORY_REVIEW_FIELDS = ['id', 'kind', 'status', 'deleted', 'evicted'] as const
const MEMORY_LIST_FIELDS = [
  'id',
  'kind',
  'status',
  'parentId',
  'scope',
  'content',
  'reinforceCount',
  'sourceTaskId',
  'sourceTaskTitle',
  'createdAt',
  'firstRecalledAt',
  'firstRecalledTaskId',
  'lastRecalledAt',
  'lastRecalledTaskId',
  'deletedAt',
] as const

function parseMemoryScope(value: string): MemoryScope {
  if (!MEMORY_SCOPE_VALUES.includes(value as MemoryScope))
    throw invalidParams('--scope 必须是 user 或 team')
  return value as MemoryScope
}

function parseMemoryKind(value: string): MemoryKind {
  if (!MEMORY_KIND_VALUES.includes(value as MemoryKind))
    throw invalidParams('--kind 必须是 quote、reinforce、forgot 或 all')
  return value as MemoryKind
}

function collect(value: string, previous: string[] = []): string[] {
  return previous.concat(value)
}

/**
 * --status 可重复、可用逗号分隔，也接受 all。
 * 未提供返回 undefined（由 Server 按 kind 取默认生效集合）。
 */
export function parseMemoryStatuses(values: readonly string[]): MemoryStatus[] | 'all' | undefined {
  if (values.length === 0) return undefined
  const flat = values
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
  if (flat.length === 0) throw invalidParams('--status 不能为空')
  if (flat.includes('all')) {
    if (flat.length !== 1) throw invalidParams('--status all 不能与其他状态同时使用')
    return 'all'
  }
  const unique = [...new Set(flat)]
  for (const value of unique) {
    if (!MEMORY_STATUS_VALUES.includes(value as MemoryStatus))
      throw invalidParams(`未知的 memory status: ${value}`)
  }
  return unique as MemoryStatus[]
}

function mutationProjection(data: unknown): Record<string, unknown> {
  return pickFields(data as Record<string, unknown>, MEMORY_MUTATION_FIELDS)
}

function isDeletedRow(row: Record<string, unknown>): boolean {
  return row.deletedAt !== null && row.deletedAt !== undefined
}

/**
 * 软删条目的 status 只是删除前的生命周期，Server 保留它供恢复使用；
 * CLI 展示按已删除处理，置空以免被 Agent 读成 draft / active。
 * 删除事实由 deletedAt / selfDeleted / deletedReason 表达，与 review --reject 的 status: null 一致。
 *
 * 只看这一行自己的删除；get 的 deletedAt 可能继承自已删的父条（selfDeleted: false），
 * 那种情况行本身仍在，status 保持原值，父条不可用由 deletedReason 表达。
 */
function withDeletedStatus<T extends Record<string, unknown>>(row: T, deleted: boolean): T {
  if (!deleted) return row
  return { ...row, status: null }
}

export function registerMemoryCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling } = services
  const memory = addPublicCommand(program, 'memory')

  // memory record
  memory
    .command('record')
    .description('记录一条记忆草稿（新建 / 强化 / 遗忘）')
    .requiredOption('--event <id>', '锚定的用户评论事件 ID', parsePositiveId)
    .requiredOption('--source-text <text>', '该评论里的逐字原话，≤40t')
    .option('--scope <scope>', 'user 或 team（仅新建时必填）', parseMemoryScope)
    .option('--reinforce <id>', '跨任务强化目标记忆 ID', parsePositiveId)
    .option('--forget <id>', '遗忘 / 撤回目标记忆 ID', parsePositiveId)
    .requiredOption('--content <text>', '一句话规则，≤40t')
    .requiredOption('--background <text>', '历史背景（不注入），≤100t')
    .requiredOption('--exposition <text>', '理论内涵（注入），≤60t')
    .action(
      withErrorHandling(
        async (opts: {
          event: number
          sourceText: string
          scope?: MemoryScope
          reinforce?: number
          forget?: number
          content: string
          background: string
          exposition: string
        }) => {
          const targets = [opts.scope, opts.reinforce, opts.forget].filter(
            (value) => value !== undefined,
          )
          if (targets.length !== 1)
            throw invalidParams('必须且只能提供 --scope、--reinforce、--forget 三者之一')
          const params: Record<string, unknown> = {
            eventId: opts.event,
            sourceText: opts.sourceText,
            content: opts.content,
            background: opts.background,
            exposition: opts.exposition,
          }
          if (opts.scope !== undefined) params.scope = opts.scope
          if (opts.reinforce !== undefined) params.reinforceId = opts.reinforce
          if (opts.forget !== undefined) params.forgetId = opts.forget
          const result = await serverApiCall('memory/record', params)
          output(result, mutationProjection)
        },
      ),
    )

  // memory review
  memory
    .command('review')
    .description('审批一条记忆草稿（--accept 生效 / --reject 软删除）')
    .argument('<id>', '记忆条目 ID', parsePositiveId)
    .option('--accept', '通过审批，让草稿生效')
    .option('--reject', '驳回草稿（软删除）')
    .action(
      withErrorHandling(async (id: number, opts: { accept?: boolean; reject?: boolean }) => {
        if (Boolean(opts.accept) === Boolean(opts.reject))
          throw invalidParams('必须且只能提供 --accept 或 --reject')
        const result = await serverApiCall('memory/review', {
          id,
          action: opts.accept ? 'accept' : 'reject',
        })
        const data = result as Record<string, unknown>
        const view = pickFields(data, MEMORY_REVIEW_FIELDS)
        // 淘汰发生在 accept 内部；不给出恢复命令，使用者只会看到一串被删条目。
        const evicted = data.evicted
        if (Array.isArray(evicted) && evicted.length > 0) {
          view.hint = '淘汰后有具体损失的条目用 beecodeai memory restore <id> 恢复。'
        }
        // TOON 与 --json 是同一份数据的两个 view；hint 也在这份数据里，不能只在 TOON 出现。
        output(view)
      }),
    )

  // memory list
  memory
    .command('list')
    .description('查看记忆（默认当前任务会注入的 quote 集合）')
    .option('--user <id>', '指定用户的用户级记忆（与 --team 互斥）', parsePositiveId)
    .option('--team <id>', '指定团队的团队级记忆（与 --user 互斥）', parsePositiveId)
    .option('--kind <kind>', 'quote、reinforce、forgot 或 all', parseMemoryKind)
    .option('--status <status>', '状态，可重复或用逗号分隔，也可传 all', collect, [])
    .option('--parent <id>', '查看某条记忆的 reinforce / forgot 子条', parsePositiveId)
    .option('--include-deleted', '包含已删除记录')
    .action(
      withErrorHandling(
        async (opts: {
          user?: number
          team?: number
          kind?: MemoryKind
          status: string[]
          parent?: number
          includeDeleted?: boolean
        }) => {
          if (opts.user !== undefined && opts.team !== undefined)
            throw invalidParams('--user 与 --team 不能同时使用')
          const params: Record<string, unknown> = {}
          if (opts.user !== undefined) params.userId = opts.user
          if (opts.team !== undefined) params.teamId = opts.team
          if (opts.kind !== undefined) params.kind = opts.kind
          const status = parseMemoryStatuses(opts.status)
          if (status !== undefined) params.status = status
          if (opts.parent !== undefined) params.parentId = opts.parent
          if (opts.includeDeleted === true) params.includeDeleted = true
          const result = (await serverApiCall('memory/list', params)) as {
            items: Record<string, unknown>[]
          }
          const view = {
            ...result,
            items: result.items.map((item) => withDeletedStatus(item, isDeletedRow(item))),
          }
          output(view, (data) => {
            const { items } = data as { items: Record<string, unknown>[] }
            return { items: pickList(items, MEMORY_LIST_FIELDS) }
          })
        },
      ),
    )

  // memory get
  memory
    .command('get')
    .description('查看单条记忆详情（quote / reinforce / forgot 都按 id 可查）')
    .argument('<id>', '记忆条目 ID', parsePositiveId)
    .action(
      withErrorHandling(async (id: number) => {
        const result = (await serverApiCall('memory/get', { id })) as {
          entry: Record<string, unknown>
          deletedChildren: Record<string, unknown>[]
        }
        output({
          ...result,
          entry: withDeletedStatus(result.entry, result.entry.selfDeleted === true),
          // deletedChildren 本身就是已删强化；它们没有 deletedAt 字段，按已删除处理。
          deletedChildren: result.deletedChildren.map((child) => withDeletedStatus(child, true)),
        })
      }),
    )

  // memory delete
  memory
    .command('delete')
    .description('删除一条记忆（用户 / 特权 Agent）')
    .argument('<id>', '记忆条目 ID', parsePositiveId)
    .action(
      withErrorHandling(async (id: number) => {
        const result = await serverApiCall('memory/delete', { id })
        output(result)
      }),
    )

  // memory restore
  memory
    .command('restore')
    .description('恢复一条被软删的已生效记忆（用户 / 智能体；智能体只能恢复容量淘汰的条目）')
    .argument('<id>', '记忆条目 ID', parsePositiveId)
    .action(
      withErrorHandling(async (id: number) => {
        const result = await serverApiCall('memory/restore', { id })
        output(result, mutationProjection)
      }),
    )
}
