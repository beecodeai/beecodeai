/**
 * task 子命令组 — 任务管理
 *
 * beecodeai task create --repo-id <repo> [--team-id <team>] --title <title> [--parent-task-id <id>]
 * beecodeai task list [--status open|closed|all] [--repo-id <repo>] [--limit <n>] [--cursor <cursor>]
 * beecodeai task get --id <id>
 * beecodeai task latest-recurring-instance --id <id>
 * beecodeai task search <query> [--repo-id <ids>] [--offset <n>]
 * beecodeai task update --id <id> [--team-id <team>] [--repo-id <repo>] [--title <title>]
 *   [--parent-task-id <parent> | --clear-parent]
 * beecodeai task close --id <id> [--permanent]
 * beecodeai task reopen --id <id>
 * beecodeai task set-owner --id <id> [--user-id <id> | --clear]
 * beecodeai task set-pinned --id <id> --pinned <true|false>
 * beecodeai task set-watching --id <id> --watching <true|false>
 * beecodeai task events --id <id> [--from-id <id> --to-id <id>] [--max-tokens <n>]
 * beecodeai task trigger --id <id>
 *
 * 所有写命令通过 requireAgentId/requireTaskId 注入 authorId + authorType='agent'
 * 作者身份由 session 私有 beecodeai wrapper 注入；缺失时写操作 fail-fast。
 *
 * 重复任务选项（create / update 共用）：--is-recurring / --no-recurring、
 * --recurrence-rule <rrule>、--dtstart <time>、--recurring-agent <id>；
 * update 另有 --clear-recurrence-rule（定时改手动）。
 */

import { readFileSync } from 'node:fs'

import type { Command } from 'commander'
import type { TaskEvent } from '../../schemas/task-events'
import { selectOpeningHistory } from '../../services/opening-history-selector'
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import {
  type CliCommandServices,
  invalidParams,
  parsePositiveId,
  parseTaskId,
} from '../runtime-services'

/** 自动注入调用者身份（agent slug + agent 类型 + 当前 Task 上下文）；程序令牌模式不填。 */
function author(services: CliCommandServices): {
  authorId?: number
  authorType?: 'agent'
  authorTaskId?: number
} {
  if (services.runtime.programMode()) return {}
  return {
    authorId: services.requireAgentId(),
    authorType: 'agent',
    authorTaskId: services.requireTaskId(),
  }
}

const TASK_LIST_FIELDS = [
  'id',
  'title',
  'status',
  'workflowStage',
  'isRecurring',
  'updatedAt',
] as const

/** task list 默认分页大小，与 Server page-cursor.ts 的 DEFAULT_PAGE_SIZE 对齐。 */
const DEFAULT_TASK_LIST_LIMIT = 50
/** task list 单页上限，与 Server page-cursor.ts 的 MAX_PAGE_SIZE 对齐。 */
const MAX_TASK_LIST_LIMIT = 100

function parseTaskListLimit(value: string): number {
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_TASK_LIST_LIMIT) {
    throw invalidParams(`limit 必须是 1..${MAX_TASK_LIST_LIMIT} 的整数`)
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

const TASK_VIEW_FIELDS = [
  'id',
  'created',
  'title',
  'status',
  'workflowStage',
  // 任务描述：重复任务的常设标准；服务端 task/get 已返回，投影保留。
  'description',
  'repoId',
  'repoName',
  'teamId',
  'teamName',
  'parentTaskId',
  'parentTitle',
  'childTasks',
  'relatedTasks',
  'sourceTaskId',
  'sourceEventId',
  'externalSourceKey',
  'ownerUserId',
  'ownerDisplayName',
  'pinnedAt',
  'watching',
  'createdByUserId',
  'creatorDisplayName',
  'agents',
  'privilegedMode',
  'privilegedExecutor',
  'autoFollowUpEnabled',
  'credentials',
  'referencedRepos',
  'isRecurring',
  'recurringSeriesId',
  'recurrenceRule',
  'dtstart',
  'timezone',
  'recurringAgents',
  'nextRunAt',
  'createdAt',
  'updatedAt',
  'closedAt',
  'lastEventId',
  'createdEventId',
] as const

function taskView(data: unknown): Record<string, unknown> {
  return pickFields(data as Record<string, unknown>, TASK_VIEW_FIELDS)
}

function collect(value: string, previous: string[] = []): string[] {
  return previous.concat(value)
}

/** task create / update 的重复任务选项（create 没有 --clear-recurrence-rule）。 */
interface RecurringCliOptions {
  isRecurring?: boolean
  /** commander 为 --no-recurring 生成的取反属性：默认 true，传了才是 false。 */
  recurring?: boolean
  recurrenceRule?: string
  dtstart?: string
  timezone?: string
  recurringAgent?: string[]
  clearRecurrenceRule?: boolean
}

/** ISO 8601 日期时间（必须含时间）或 13 位 epoch 毫秒，转 epoch ms；其余 fail-fast。 */
function parseDtstart(value: string): number {
  const message =
    '--dtstart 需要 ISO 8601 日期时间（如 2026-10-18T09:00:00+08:00）或 13 位 epoch 毫秒'
  if (/^\d+$/.test(value)) {
    if (value.length < 13) throw invalidParams(message)
    const ms = Number(value)
    if (!Number.isSafeInteger(ms)) throw invalidParams(message)
    return ms
  }
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value)) throw invalidParams(message)
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) throw invalidParams(message)
  return ms
}

/**
 * 把重复任务选项翻译成 Server 参数。
 *
 * - 显式开关优先；未显式但给了规则/智能体时隐式开启（避免 Server 对普通任务静默丢弃规则）；
 * - 互相矛盾的 flag 组合本地 fail-fast，不发 HTTP；
 * - 不传 isRecurring 时由 Server 保持原值（update）或默认 false（create）。
 */
function recurringParams(opts: RecurringCliOptions): Record<string, unknown> {
  const explicit = opts.isRecurring === true ? true : opts.recurring === false ? false : undefined
  const clear = opts.clearRecurrenceRule === true
  const recurringAgents = opts.recurringAgent ?? []
  const hasAgent = recurringAgents.length > 0
  const detailProvided = opts.recurrenceRule !== undefined || opts.dtstart !== undefined || hasAgent
  if (explicit === true && opts.recurring === false)
    throw invalidParams('--is-recurring 与 --no-recurring 不能同时使用')
  if (explicit === false && (detailProvided || clear))
    throw invalidParams('--no-recurring 不能与其它重复设置选项同时使用')
  if (clear && (opts.recurrenceRule !== undefined || opts.dtstart !== undefined))
    throw invalidParams('--clear-recurrence-rule 不能与 --recurrence-rule/--dtstart 同时使用')
  const params: Record<string, unknown> = {}
  if (explicit === undefined) {
    if (detailProvided) params.isRecurring = true
  } else {
    params.isRecurring = explicit
  }
  if (opts.recurrenceRule !== undefined) params.recurrenceRule = opts.recurrenceRule
  if (opts.dtstart !== undefined) params.dtstart = parseDtstart(opts.dtstart)
  if (opts.timezone !== undefined) params.timezone = opts.timezone
  if (hasAgent) params.recurringAgentIds = recurringAgents.map(parsePositiveId)
  if (clear) {
    params.recurrenceRule = null
    params.dtstart = null
  }
  return params
}

/**
 * 创建任务时的时区：--timezone > 当前任务时区 > daemon 本机时区。
 *
 * Agent 常常不知道用户在哪个时区，所以不给必传；继承当前任务时区是为了拿到客户端时区。
 * 本机也取不到时直接报错，不静默落 UTC。
 */
async function createTimezone(
  services: CliCommandServices,
  explicit: string | undefined,
): Promise<string> {
  if (explicit !== undefined) return explicit
  if (!services.runtime.programMode()) {
    try {
      const context = (await services.serverApiCall('task/get', {
        id: services.requireTaskId(),
      })) as { timezone?: unknown }
      if (typeof context.timezone === 'string' && context.timezone.length > 0)
        return context.timezone
    } catch {
      // 没有任务上下文（或读不到）时按本机时区。
    }
  }
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (!host) throw invalidParams('无法确定本机时区，请用 --timezone 指定')
  return host
}

function parseRepoIds(values: string[]): number[] {
  const repoIds = values.flatMap((value) => value.split(',').map((item) => Number(item.trim())))
  if (repoIds.some((repoId) => !Number.isSafeInteger(repoId) || repoId <= 0)) {
    throw invalidParams('Repo ID 必须是正整数')
  }
  return [...new Set(repoIds)]
}

function parseOffset(value: string): number {
  const offset = Number(value)
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw invalidParams('offset 必须是非负整数')
  }
  return offset
}

/** 显式布尔参数：只接受 true/false（与 credential --auto-materialize 同口径）。 */
function parseExplicitBoolean(value: string, flag: string): boolean {
  if (value === 'true') return true
  if (value === 'false') return false
  throw invalidParams(`${flag} 只能是 true 或 false`)
}

/** task events --max-tokens 的 token 预算：必填正整数。 */
function parseMaxTokens(value: string): number {
  const tokens = Number(value)
  if (!Number.isSafeInteger(tokens) || tokens <= 0) {
    throw invalidParams('--max-tokens 必须是正整数')
  }
  return tokens
}

/**
 * 省略节点：表示此位置省略了 fromId..toId 共 count 条真实事件，
 * 语义与自动投递的 <task-events-omitted> 一致。
 */
export interface TaskEventOmission {
  type: 'task_events_omitted'
  fromId: number
  toId: number
  count: number
}

/** task events 的列表元素：真实事件或省略节点，混排在同一数组、整体按事件顺序。 */
export type TaskEventListItem = TaskEvent | TaskEventOmission

/** 混排排序键：真实事件用 id，省略节点用 fromId；两者永不相等（被省略的 id 不会被选中）。 */
function eventListItemOrder(item: TaskEventListItem): number {
  return 'id' in item ? item.id : item.fromId
}

export function registerTaskCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling } = services
  const currentAuthor = () => author(services)
  const task = addPublicCommand(program, 'task')

  // task create
  task
    .command('create')
    .description('创建任务')
    .option('--team-id <team>', '归属团队 ID；可选，必须与代码库所属团队一致', parsePositiveId)
    .option('--repo-id <repo>', '项目 ID', parsePositiveId)
    .option('--title <title>', '任务标题')
    .option(
      '--replace <id>',
      '改重复任务（改描述或标题）时用它替代未关闭的重复任务，不要另建新任务。\n新任务沿用重复规则、时区、默认智能体、凭证和负责人。\n成员不复制，下次触发时按默认智能体加入。\n旧任务只是停止重复，仍要按正常流程关闭。\n改描述时先给负责人看旧→新 diff，确认后再创建。\n替代时只能改标题和描述，不传就沿用旧任务（--source-event 照常传）。\n团队、代码库、父任务、重复规则、时区、默认智能体、成员或职责都不要传。',
      parsePositiveId,
    )
    .option('--description <description>', '任务描述')
    .option('--description-file <path>', '从文件读取任务描述（长内容或含代码块时使用）')
    .option('--parent-task-id <id>', '父任务 ID', parsePositiveId)
    .option(
      '--source-event <id>',
      '触发本次创建的事件 ID（Agent 创建时必填；程序令牌模式不需要）',
      parsePositiveId,
    )
    .option(
      '--external-source-key <key>',
      '外部对象的键（URL / Message-ID / 告警指纹等）；同一个 key 重复调用返回原任务，不假设是 URL',
    )
    .option('--is-recurring', '设为重复任务')
    .option('--no-recurring', '设为普通任务（默认）')
    .option(
      '--recurrence-rule <rrule>',
      '定时重复规则（RRULE），如 FREQ=DAILY;INTERVAL=1；与 --dtstart 成对；只支持 MINUTELY、HOURLY、DAILY、WEEKLY、MONTHLY，可选 INTERVAL、COUNT、UNTIL；周规则需要 BYDAY，月规则需要 BYMONTHDAY；不接受 BYHOUR、BYMINUTE 等字段',
    )
    .option(
      '--dtstart <time>',
      '定时重复首次触发时间：ISO 8601 日期时间或 13 位 epoch 毫秒；与 --recurrence-rule 成对',
    )
    .option(
      '--timezone <iana>',
      '任务时区（IANA 名称，如 Asia/Shanghai）；不传则依次取当前任务时区、本机时区，都取不到时报错',
    )
    .option(
      '--recurring-agent <id>',
      '重复任务的默认智能体，可重复：1 个兼任执行者和审查者，2 个第一个执行者、第二个审查者。\n没设置时不能创建或开启重复任务。',
      collect,
    )
    .action(
      withErrorHandling(
        async (
          opts: {
            teamId?: number
            repoId?: number
            title?: string
            replace?: number
            description?: string
            descriptionFile?: string
            parentTaskId?: number
            sourceEvent?: number
            externalSourceKey?: string
          } & RecurringCliOptions,
        ) => {
          if (opts.description !== undefined && opts.descriptionFile !== undefined) {
            throw invalidParams('不能同时指定 --description 和 --description-file')
          }
          if (
            opts.replace === undefined &&
            (opts.repoId === undefined || opts.title === undefined)
          ) {
            throw invalidParams(
              '创建任务必须提供 --repo-id 和 --title；替代重复任务时用 --replace <id>',
            )
          }
          if (!services.runtime.programMode() && opts.sourceEvent === undefined)
            throw invalidParams('Agent 创建任务必须提供 --source-event')
          const description = opts.descriptionFile
            ? readFileSync(opts.descriptionFile, 'utf8')
            : opts.description
          const recurring = recurringParams(opts)
          // 新任务都带时区；replace 继承被替代任务的时区，不读入参。
          if (opts.replace === undefined)
            recurring.timezone = await createTimezone(services, opts.timezone)
          const params: Record<string, unknown> = {
            ...(opts.teamId === undefined ? {} : { teamId: opts.teamId }),
            ...(opts.repoId === undefined ? {} : { repoId: opts.repoId }),
            ...(opts.title === undefined ? {} : { title: opts.title }),
            ...(opts.replace === undefined ? {} : { replaceTaskId: opts.replace }),
            ...currentAuthor(),
            ...recurring,
            ...(opts.externalSourceKey === undefined
              ? {}
              : { externalSourceKey: opts.externalSourceKey }),
          }
          if (description !== undefined) {
            params.description = description
          }
          if (opts.parentTaskId !== undefined) {
            params.parentTaskId = opts.parentTaskId
          }
          if (opts.sourceEvent !== undefined) params.sourceEventId = opts.sourceEvent
          const result = await serverApiCall('task/create', params)
          output(taskView(result))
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
        output(taskView(result))
      }),
    )
    .addHelpText(
      'after',
      '\n说明：lastEventId 是任务最新事件 ID（快照水位），不是已读位置；取新事件用 task events --from-id <lastEventId+1>。' +
        '\ncreatedEventId 是任务创建事件 ID；为 null 表示没有创建事件。' +
        '\ndescription 是任务当前描述（与创建事件正文同源）；完整上下文看 task events。',
    )

  // task latest-recurring-instance
  task
    .command('latest-recurring-instance')
    .description('定位重复任务系列的最新实例')
    .requiredOption('--id <id>', '系列中任意一个实例的任务 ID（含已关闭实例）', parseTaskId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('task/getLatestRecurringInstance', { id: opts.id })
        output(taskView(result))
      }),
    )
    .addHelpText(
      'after',
      '\n说明：返回系列里最新的实例，可能已关闭；系列还没停止时，这个实例是 open 且 isRecurring=true。',
    )

  // task search
  task
    .command('search <query>')
    .description('搜索 Task 标题、描述、Event 正文和任务 ID')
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
        output(taskView(result))
      }),
    )

  // task update
  task
    .command('update')
    .description('更新任务')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .option('--title <title>', '新标题')
    .option('--team-id <team>', '更换任务团队（仅未开始的任务）', parsePositiveId)
    .option('--repo-id <repo>', '更换任务代码库（仅未开始的任务）', parsePositiveId)
    .option(
      '--parent-task-id <id>',
      '父任务 ID；与 --clear-parent 互斥，可和标题等一起改',
      parsePositiveId,
    )
    .option('--clear-parent', '清除父任务，变成独立任务；与 --parent-task-id 互斥')
    .option(
      '--description <desc>',
      '任务描述（仅待办任务可修改；重复任务已开始运行时用 task create --replace <id>）',
    )
    .option(
      '--description-file <path>',
      '从文件读取任务描述（仅待办任务可修改；重复任务已开始运行时用 task create --replace <id>）',
    )
    .option('--is-recurring', '设为重复任务')
    .option('--no-recurring', '取消重复任务')
    .option(
      '--recurrence-rule <rrule>',
      '定时重复规则（RRULE），如 FREQ=DAILY;INTERVAL=1；与 --dtstart 成对；只支持 MINUTELY、HOURLY、DAILY、WEEKLY、MONTHLY，可选 INTERVAL、COUNT、UNTIL；周规则需要 BYDAY，月规则需要 BYMONTHDAY；不接受 BYHOUR、BYMINUTE 等字段',
    )
    .option(
      '--dtstart <time>',
      '定时重复首次触发时间：ISO 8601 日期时间或 13 位 epoch 毫秒；与 --recurrence-rule 成对',
    )
    .option(
      '--timezone <iana>',
      '任务时区（IANA 名称，如 Asia/Shanghai）；单独提交只改时区，不重排规则钟点，也不能和其它字段一起改；与 --recurrence-rule / --dtstart 一起提交时按新设置生效',
    )
    .option(
      '--recurring-agent <id>',
      '重复任务的默认智能体，可重复：1 个兼任执行者和审查者，2 个第一个执行者、第二个审查者。\n没设置时不能创建或开启重复任务。',
      collect,
    )
    .option('--clear-recurrence-rule', '清除定时规则改为手动触发（保留重复任务）')
    .action(
      withErrorHandling(
        async (
          opts: {
            id: number
            teamId?: number
            repoId?: number
            title?: string
            description?: string
            descriptionFile?: string
            parentTaskId?: number
            clearParent?: boolean
          } & RecurringCliOptions,
        ) => {
          if (opts.parentTaskId !== undefined && opts.clearParent)
            throw invalidParams('--parent-task-id 与 --clear-parent 不能同时使用')
          if (opts.description !== undefined && opts.descriptionFile !== undefined) {
            throw invalidParams('不能同时指定 --description 和 --description-file')
          }
          const description = opts.descriptionFile
            ? readFileSync(opts.descriptionFile, 'utf8')
            : opts.description
          // 改时区是独立动作：单独提交只换时区解释，不和其他字段混在一次更新里。
          if (
            opts.timezone !== undefined &&
            opts.recurrenceRule === undefined &&
            opts.dtstart === undefined &&
            (opts.title !== undefined ||
              description !== undefined ||
              opts.teamId !== undefined ||
              opts.repoId !== undefined ||
              opts.parentTaskId !== undefined ||
              opts.clearParent)
          )
            throw invalidParams('--timezone 单独提交只改时区，不能和标题 / 描述 / 归属一起改')
          const params: Record<string, unknown> = {
            id: opts.id,
            ...currentAuthor(),
            ...recurringParams(opts),
          }
          if (opts.title) params.title = opts.title
          if (opts.teamId !== undefined) params.teamId = opts.teamId
          if (opts.repoId !== undefined) params.repoId = opts.repoId
          if (opts.clearParent) params.parentTaskId = null
          else if (opts.parentTaskId !== undefined) params.parentTaskId = opts.parentTaskId
          if (description !== undefined) params.description = description
          const result = await serverApiCall('task/update', params)
          output(taskView(result))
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
        output(taskView(result))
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
          throw invalidParams('--user-id 与 --clear 必须且只能指定一个')
        }
        const result = await serverApiCall('task/setOwner', {
          id: opts.id,
          userId: opts.clear ? null : opts.userId,
          ...currentAuthor(),
        })
        output(taskView(result))
      }),
    )

  // task set-pinned
  task
    .command('set-pinned')
    .description('设置任务置顶（写入任务负责人）')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .requiredOption('--pinned <value>', '是否置顶：true 或 false')
    .action(
      withErrorHandling(async (opts: { id: number; pinned: string }) => {
        const result = await serverApiCall('task/setPinned', {
          id: opts.id,
          pinned: parseExplicitBoolean(opts.pinned, '--pinned'),
        })
        output(result)
      }),
    )
    .addHelpText('after', '\n说明：只有该任务的执行者可以设置；写入任务负责人。')

  // task set-watching
  task
    .command('set-watching')
    .description('设置任务关注（写入任务负责人）')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .requiredOption('--watching <value>', '是否关注：true 或 false')
    .action(
      withErrorHandling(async (opts: { id: number; watching: string }) => {
        const result = await serverApiCall('task/setWatching', {
          id: opts.id,
          watching: parseExplicitBoolean(opts.watching, '--watching'),
        })
        output(result)
      }),
    )
    .addHelpText('after', '\n说明：只有该任务的执行者可以设置；写入任务负责人。')

  // task events
  task
    .command('events')
    .description('查看任务事件')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .option('--from-id <id>', '事件区间起始 ID（包含）', parsePositiveId)
    .option('--to-id <id>', '事件区间结束 ID（包含）', parsePositiveId)
    .option(
      '--max-tokens <n>',
      '按 token 预算返回关键事件，被省略区间以 task_events_omitted 节点标出；不传则返回全部事件',
      parseMaxTokens,
    )
    .action(
      withErrorHandling(
        async (opts: { id: number; fromId?: number; toId?: number; maxTokens?: number }) => {
          if (opts.fromId !== undefined && opts.toId !== undefined && opts.toId < opts.fromId)
            throw invalidParams('--to-id 不能小于 --from-id')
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
          if (opts.maxTokens === undefined) {
            output({
              items: events,
              ...(truncatedAfter === null ? {} : { truncatedAfterEventId: truncatedAfter }),
            })
            return
          }
          // 复用自动投递同一套优先级选择器：P0（负责人评论 + 首尾 10 条）无条件保留，
          // 其余按优先级装预算；估算与输出口径一致（JSON UTF-8 字节 ÷ 4）。
          const selection = selectOpeningHistory(events as unknown as TaskEvent[], {
            budget: opts.maxTokens,
            estimateEvent: (event) => Buffer.byteLength(JSON.stringify(event)) / 4,
            estimateOmission: (omission) =>
              Buffer.byteLength(
                JSON.stringify({
                  type: 'task_events_omitted',
                  fromId: omission.fromId,
                  toId: omission.toId,
                  count: omission.count,
                }),
              ) / 4,
          })
          const items: TaskEventListItem[] = [
            ...selection.events,
            ...selection.omissions.map((omission) => ({
              type: 'task_events_omitted' as const,
              fromId: omission.fromId,
              toId: omission.toId,
              count: omission.count,
            })),
          ].sort((left, right) => eventListItemOrder(left) - eventListItemOrder(right))
          output({
            items,
            estimatedTokens: Math.ceil(selection.estimatedTokens),
            overflow: selection.overflow,
            ...(truncatedAfter === null ? {} : { truncatedAfterEventId: truncatedAfter }),
          })
        },
      ),
    )

  // task trigger
  task
    .command('trigger')
    .description('手动触发重复任务')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('task/trigger', { id: opts.id, ...currentAuthor() })
        output(taskView(result))
      }),
    )
}
