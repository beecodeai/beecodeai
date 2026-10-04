/**
 * task 子命令组 — 任务管理
 *
 * beecodeai task create --repo-id <repo> --title <title> [--parent-task-id <id>]
 * beecodeai task list [--status open|closed|all] [--repo-id <repo>] [--limit <n>] [--cursor <cursor>]
 * beecodeai task get --id <id>
 * beecodeai task search <query> [--repo-id <ids>] [--offset <n>]
 * beecodeai task update --id <id> [--title <title>]
 * beecodeai task close --id <id> [--permanent]
 * beecodeai task reopen --id <id>
 * beecodeai task auto-follow-up --id <id> --disable
 * beecodeai task set-owner --id <id> [--user-id <id> | --clear]
 * beecodeai task link --id <id> --related-id <related>
 * beecodeai task events --id <id> [--from-id <id> --to-id <id>]
 * beecodeai task trigger --id <id>
 *
 * 所有写命令通过 requireAgentId/requireTaskId 注入 authorId + authorType='agent'
 * 作者身份由 session 私有 beecodeai wrapper 注入；缺失时写操作 fail-fast。
 */

import { readFileSync } from 'node:fs'

import type { Command } from 'commander'
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parsePositiveId, parseTaskId } from '../runtime-services'

/** 自动注入调用者身份（agent slug + agent 类型 + 当前 Task 上下文） */
function author(services: CliCommandServices): {
  authorId: number
  authorType: 'agent'
  authorTaskId: number
} {
  return {
    authorId: services.requireAgentId(),
    authorType: 'agent',
    authorTaskId: services.requireTaskId(),
  }
}

const TASK_LIST_FIELDS = ['id', 'title', 'status', 'workflowStage', 'updatedAt'] as const

/** task list 默认分页大小，与 Server page-cursor.ts 的 DEFAULT_PAGE_SIZE 对齐。 */
const DEFAULT_TASK_LIST_LIMIT = 50
/** task list 单页上限，与 Server page-cursor.ts 的 MAX_PAGE_SIZE 对齐。 */
const MAX_TASK_LIST_LIMIT = 100

function parseTaskListLimit(value: string): number {
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TASK_LIST_LIMIT) {
    throw new Error(`limit 必须是 1..${MAX_TASK_LIST_LIMIT} 的整数`)
  }
  return limit
}

/**
 * task list 默认输出投影：保留 Server 分页元数据（total/hasMore/nextCursor），行按
 * TASK_LIST_FIELDS 投影。元数据缺失时省略而不补 null（非分页 legacy 响应没有这些字段）。
 */
function projectTaskList(data: unknown): Record<string, unknown> {
  const response = data as {
    items: Record<string, unknown>[]
    total?: number
    hasMore?: boolean
    nextCursor?: string | null
  }
  return {
    ...(response.total === undefined ? {} : { total: response.total }),
    ...(response.hasMore === undefined ? {} : { hasMore: response.hasMore }),
    ...(response.nextCursor === undefined ? {} : { nextCursor: response.nextCursor }),
    items: pickList(response.items, TASK_LIST_FIELDS),
  }
}

const TASK_DETAIL_FIELDS = [
  'id',
  'repoId',
  'title',
  'description',
  'status',
  'workflowStage',
  'privilegedMode',
  'autoFollowUpEnabled',
  'lastEventId',
  'agentIds',
  'pausedAgentIds',
  'executorAgentId',
  'reviewerAgentId',
  'sourceEventId',
  'createdAt',
  'updatedAt',
  'closedAt',
] as const

function collect(value: string, previous: string[] = []): string[] {
  return previous.concat(value)
}

function parseRepoIds(values: string[]): number[] {
  const repoIds = values.flatMap((value) => value.split(',').map((item) => Number(item.trim())))
  if (repoIds.some((repoId) => !Number.isSafeInteger(repoId) || repoId <= 0)) {
    throw new Error('Repo ID 必须是正整数')
  }
  return [...new Set(repoIds)]
}

function parseOffset(value: string): number {
  const offset = Number(value)
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('offset 必须是非负整数')
  }
  return offset
}

export function registerTaskCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling, write } = services
  const currentAuthor = () => author(services)
  const task = addPublicCommand(program, 'task')

  // task create
  task
    .command('create')
    .description('创建任务')
    .requiredOption('--repo-id <repo>', '项目 ID', parsePositiveId)
    .requiredOption('--title <title>', '任务标题')
    .option(
      '--description <description>',
      '任务描述；描述里的 @ 不会分配成员（加成员请在评论里 @）',
    )
    .option('--description-file <path>', '从文件读取任务描述（长内容或含代码块时使用）')
    .option('--parent-task-id <id>', '父任务 ID', parsePositiveId)
    .requiredOption('--source-event <id>', '触发本次创建的事件 ID', parsePositiveId)
    .action(
      withErrorHandling(
        async (opts: {
          repoId: number
          title: string
          description?: string
          descriptionFile?: string
          parentTaskId?: number
          sourceEvent: number
        }) => {
          if (opts.description !== undefined && opts.descriptionFile !== undefined) {
            throw new Error('不能同时指定 --description 和 --description-file')
          }
          const description = opts.descriptionFile
            ? readFileSync(opts.descriptionFile, 'utf8')
            : opts.description
          const params: Record<string, unknown> = {
            repoId: opts.repoId,
            title: opts.title,
            ...currentAuthor(),
          }
          if (description !== undefined) {
            params.description = description
          }
          if (opts.parentTaskId !== undefined) {
            params.parentTaskId = opts.parentTaskId
          }
          params.sourceEventId = opts.sourceEvent
          const result = await serverApiCall('task/create', params)
          output(result, (data) => pickFields(data as Record<string, unknown>, TASK_DETAIL_FIELDS))
        },
      ),
    )

  // task list
  task
    .command('list')
    .description('列出任务（默认 open，按更新时间倒序，一页 50 条）')
    .option('--status <status>', '状态筛选: open|closed|all（默认 open）', 'open')
    .option('--repo-id <repo>', '项目 ID 筛选（可重复或逗号分隔）', collect, [])
    .option(
      '--limit <n>',
      `每页条数，默认 ${DEFAULT_TASK_LIST_LIMIT}，最大 ${MAX_TASK_LIST_LIMIT}`,
      parseTaskListLimit,
    )
    .option('--cursor <cursor>', '上一页返回的 nextCursor，用于继续翻页')
    .option('--is-recurring', '只看重复任务')
    .action(
      withErrorHandling(
        async (opts: {
          status: string
          repoId: string[]
          limit?: number
          cursor?: string
          isRecurring?: boolean
        }) => {
          // 始终显式传 limit，稳定走 Server 分页支路并拿到 total/hasMore/nextCursor。
          const params: Record<string, unknown> = {
            limit: opts.limit ?? DEFAULT_TASK_LIST_LIMIT,
          }
          if (opts.status !== 'all') params.status = opts.status
          if (opts.repoId.length > 0) params.repoIds = parseRepoIds(opts.repoId)
          if (opts.cursor !== undefined) params.cursor = opts.cursor
          if (opts.isRecurring) params.isRecurring = true
          const result = await serverApiCall('task/list', params)
          output(result, projectTaskList)
        },
      ),
    )

  // task get
  task
    .command('get')
    .description('获取任务详情')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('task/get', { id: opts.id })
        output(result, (data) => pickFields(data as Record<string, unknown>, TASK_DETAIL_FIELDS))
      }),
    )

  // task search
  task
    .command('search <query>')
    .description('搜索 Task 标题、描述和 Event 正文')
    .option('--repo-id <ids>', '代码库 ID（可重复或逗号分隔）', collect, [])
    .option('--offset <n>', '结果偏移量', parseOffset)
    .action(
      withErrorHandling(async (query: string, opts: { repoId: string[]; offset?: number }) => {
        const params: Record<string, unknown> = { query }
        if (opts.repoId.length > 0) params.repoIds = parseRepoIds(opts.repoId)
        if (opts.offset !== undefined) params.offset = opts.offset
        const result = await serverApiCall('task/search', params)
        output(result)
      }),
    )

  // task close
  task
    .command('close')
    .description('关闭任务')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .option('--permanent', '永久关闭重复任务（不再自动创建下一个实例）')
    .action(
      withErrorHandling(async (opts: { id: number; permanent?: boolean }) => {
        const params: Record<string, unknown> = { id: opts.id, ...currentAuthor() }
        if (opts.permanent) {
          params.permanent = true
        }
        const result = await serverApiCall('task/close', params)
        output(result, (data) => pickFields(data as Record<string, unknown>, TASK_DETAIL_FIELDS))
      }),
    )

  // task update
  task
    .command('update')
    .description('更新任务')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .option('--title <title>', '新标题')
    .option('--description <desc>', '任务描述（仅待办任务可修改）')
    .option('--description-file <path>', '从文件读取任务描述（仅待办任务可修改）')
    .action(
      withErrorHandling(
        async (opts: {
          id: number
          title?: string
          description?: string
          descriptionFile?: string
        }) => {
          if (opts.description !== undefined && opts.descriptionFile !== undefined) {
            throw new Error('不能同时指定 --description 和 --description-file')
          }
          const description = opts.descriptionFile
            ? readFileSync(opts.descriptionFile, 'utf8')
            : opts.description
          const params: Record<string, unknown> = { id: opts.id, ...currentAuthor() }
          if (opts.title) params.title = opts.title
          if (description !== undefined) params.description = description
          const result = await serverApiCall('task/update', params)
          output(result, (data) => pickFields(data as Record<string, unknown>, TASK_DETAIL_FIELDS))
        },
      ),
    )

  // task reopen
  task
    .command('reopen')
    .description('重新打开任务')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('task/reopen', { id: opts.id, ...currentAuthor() })
        output(result, (data) => pickFields(data as Record<string, unknown>, TASK_DETAIL_FIELDS))
      }),
    )

  // task auto-follow-up
  task
    .command('auto-follow-up')
    .description('以 reviewer 身份关闭任务自动跟进')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .requiredOption('--disable', '关闭自动跟进')
    .action(
      withErrorHandling(async (opts: { id: number; disable: boolean }) => {
        const result = await serverApiCall('task/setAutoFollowUp', {
          id: opts.id,
          enabled: false,
          ...currentAuthor(),
        })
        output(result, (data) => pickFields(data as Record<string, unknown>, TASK_DETAIL_FIELDS))
      }),
    )

  // task set-owner
  task
    .command('set-owner')
    .description('设置/清空任务负责人')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .option('--user-id <id>', '负责人用户 ID', parsePositiveId)
    .option('--clear', '清空负责人')
    .action(
      withErrorHandling(async (opts: { id: number; userId?: number; clear?: boolean }) => {
        if ((opts.userId !== undefined) === Boolean(opts.clear)) {
          throw new Error('--user-id 与 --clear 必须且只能指定一个')
        }
        const result = await serverApiCall('task/setOwner', {
          id: opts.id,
          userId: opts.clear ? null : opts.userId,
          ...currentAuthor(),
        })
        output(result, (data) => pickFields(data as Record<string, unknown>, TASK_DETAIL_FIELDS))
      }),
    )

  // task link
  task
    .command('link')
    .description('关联任务')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .requiredOption('--related-id <related>', '关联的任务 ID', parseTaskId)
    .action(
      withErrorHandling(async (opts: { id: number; relatedId: number }) => {
        const result = await serverApiCall('task/link', {
          id: opts.id,
          relatedId: opts.relatedId,
          ...currentAuthor(),
        })
        output(result, (data) => pickFields(data as Record<string, unknown>, TASK_DETAIL_FIELDS))
      }),
    )

  // task change-repo
  task
    .command('change-repo')
    .description('更换任务代码库；存在执行数据时需使用 --confirm-reset 确认清理')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .requiredOption('--target-repo-id <repo>', '目标项目 ID', parsePositiveId)
    .option('--confirm-reset', '确认清理执行数据后更换代码库')
    .action(
      withErrorHandling(
        async (opts: { id: number; targetRepoId: number; confirmReset?: boolean }) => {
          const params: Record<string, unknown> = {
            id: opts.id,
            repoId: opts.targetRepoId,
          }
          if (opts.confirmReset) params.confirmReset = true
          const result = await serverApiCall('task/changeRepo', params)
          output(result, (data) => {
            const response = data as {
              task: Record<string, unknown>
              resetRequired: boolean
            }
            if (response.resetRequired) {
              write(
                '更换代码库需要清理执行数据。确认后将停止并移除 Agent、关闭自动跟进和重复调度，将现有 Session 标记为废弃，并删除消息及 managed workdir。',
              )
              write('确认继续请重新执行并添加 --confirm-reset。')
              return
            }
            return pickFields(response.task, TASK_DETAIL_FIELDS)
          })
        },
      ),
    )

  // task events
  task
    .command('events')
    .description('查看任务事件')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .option('--from-id <id>', '事件区间起始 ID（包含）', parsePositiveId)
    .option('--to-id <id>', '事件区间结束 ID（包含）', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number; fromId?: number; toId?: number }) => {
        if (opts.fromId !== undefined && opts.toId !== undefined && opts.toId < opts.fromId)
          throw new Error('--to-id 不能小于 --from-id')
        // 区间回取可能跨越多页（Server 对 throughEventId 查询按页截断）：
        // 循环拉取到区间覆盖或没有更多为止；单次命令设硬上限防失控，超限输出续读位置。
        const PAGE_SIZE = 100
        const MAX_EVENTS = 2_000
        const events: Record<string, unknown>[] = []
        let afterEventId = opts.fromId !== undefined ? opts.fromId - 1 : 0
        let truncatedAfter: number | null = null
        for (;;) {
          const params: Record<string, unknown> = {
            taskId: opts.id,
            afterEventId,
            limit: PAGE_SIZE,
          }
          if (opts.toId !== undefined) params.throughEventId = opts.toId
          const page = (await serverApiCall('task/getEvents', params)) as {
            items: Record<string, unknown>[]
            hasMore?: boolean
            nextAfterEventId?: number
          }
          events.push(...page.items)
          const nextAfter = page.nextAfterEventId ?? afterEventId
          if (page.hasMore !== true || nextAfter <= afterEventId) break
          afterEventId = nextAfter
          if (events.length >= MAX_EVENTS) {
            truncatedAfter = afterEventId
            break
          }
        }
        output({
          items: events,
          ...(truncatedAfter === null ? {} : { truncatedAfterEventId: truncatedAfter }),
        })
      }),
    )

  // task trigger
  task
    .command('trigger')
    .description('手动触发重复任务（创建下一个实例）')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('task/trigger', { id: opts.id, ...currentAuthor() })
        output(result, (data) => pickFields(data as Record<string, unknown>, TASK_DETAIL_FIELDS))
      }),
    )
}
