/**
 * task 子命令组 — 任务管理
 *
 * beecodeai task create --repo-id <repo> --title <title> [--parent-task-id <id>]
 * beecodeai task list [--status open|closed] [--repo-id <repo>]
 * beecodeai task get --id <id>
 * beecodeai task search <query> [--repo-id <ids>] [--offset <n>]
 * beecodeai task update --id <id> [--title <title>]
 * beecodeai task close --id <id> [--permanent]
 * beecodeai task reopen --id <id>
 * beecodeai task auto-follow-up --id <id> --disable
 * beecodeai task update-agents --id <id> [--pause <a1>] [--resume <a2>]
 *   [--executor <a2>] [--reviewer <a3>] [--remove <a4,a5>]
 * beecodeai task link --id <id> --related-id <related>
 * beecodeai task events --id <id> [--from-id <id> --to-id <id>]
 * beecodeai task trigger --id <id>
 *
 * 所有写命令通过 requireAgentId/requireTaskId 注入 authorId + authorType='agent'
 * 作者身份由 session 私有 beecodeai wrapper 注入；缺失时写操作 fail-fast。
 */

import { readFileSync } from 'node:fs'

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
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

const TASK_LIST_COLUMNS = [
  { header: 'ID', key: 'id', format: (value: unknown) => `#${String(value)}` },
  { header: 'TITLE', key: 'title' },
  { header: 'STATUS', key: 'status' },
  { header: 'WORKFLOW', key: 'workflowStage' },
  {
    header: 'ACTIVE',
    key: 'agentIds',
    format: (v: unknown) => (Array.isArray(v) ? String(v.length) : '0'),
  },
  {
    header: 'PAUSED',
    key: 'pausedAgentIds',
    format: (v: unknown) => (Array.isArray(v) ? String(v.length) : '0'),
  },
  { header: 'UPDATED', key: 'updatedAt', format: (v: unknown) => formatTimestamp(v) },
]

const TASK_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['repoId', '项目'],
  ['title', '标题'],
  ['status', '状态'],
  ['workflowStage', '流程阶段'],
  ['privilegedMode', '特权模式'],
  ['autoFollowUpEnabled', '自动跟进'],
  ['lastEventId', '最后事件ID'],
  ['createdAt', '创建时间'],
  ['updatedAt', '更新时间'],
  ['closedAt', '关闭时间'],
]

const TASK_AGENT_COLUMNS = [
  { header: 'AgentID', key: 'agentId' },
  { header: '状态', key: 'status' },
  { header: '角色', key: 'roles' },
]

export function formatTaskDetail(
  task: Record<string, unknown>,
  write: (value: string) => void,
): void {
  formatDetail({ ...task, id: `#${String(task.id)}` }, TASK_DETAIL_FIELDS, write)
  write('')
  formatTaskAgents(task, write)
}

function formatTaskAgents(task: Record<string, unknown>, write: (value: string) => void): void {
  const active = Array.isArray(task.agentIds) ? task.agentIds.filter(isNumber) : []
  const paused = Array.isArray(task.pausedAgentIds) ? task.pausedAgentIds.filter(isNumber) : []
  const executor = typeof task.executorAgentId === 'number' ? task.executorAgentId : null
  const reviewer = typeof task.reviewerAgentId === 'number' ? task.reviewerAgentId : null
  const memberIds = new Set([...active, ...paused])
  const invalidRoleAgentIds = [...new Set([executor, reviewer].filter(isNumber))].filter(
    (agentId) => !memberIds.has(agentId),
  )
  const rows = [
    ...active.map((agentId) => taskAgentRow(agentId, '在岗', executor, reviewer)),
    ...paused.map((agentId) => taskAgentRow(agentId, '已停用', executor, reviewer)),
    ...invalidRoleAgentIds.map((agentId) =>
      taskAgentRow(agentId, '异常（非成员）', executor, reviewer),
    ),
  ]

  if (rows.length === 0) {
    write('AgentID  状态  角色')
    write('(无成员)')
    return
  }
  formatTable(rows, TASK_AGENT_COLUMNS, write)
}

function taskAgentRow(
  agentId: number,
  status: '在岗' | '已停用' | '异常（非成员）',
  executor: number | null,
  reviewer: number | null,
): Record<string, unknown> {
  const roles: string[] = []
  if (agentId === executor) roles.push('执行者')
  if (agentId === reviewer) roles.push('审查者')
  return { agentId: agentId, status, roles: roles.join('+') || '-' }
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function parseAgentList(value: string | undefined): number[] {
  if (!value) return []
  const agentIds = value.split(',').map((agentId) => Number(agentId.trim()))
  if (agentIds.some((agentId) => !Number.isSafeInteger(agentId) || agentId <= 0)) {
    throw new Error('Agent ID 必须是正整数')
  }
  return agentIds
}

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

interface TaskSearchResponse {
  items: Array<{
    task: { id: number; title: string }
    match: { parts: Array<{ text: string; highlighted: boolean }> }
  }>
  nextOffset: number | null
}

const EVENT_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['type', '类型'],
  ['taskId', '任务'],
  ['authorId', '作者'],
  ['authorType', '作者类型'],
  ['createdAt', '时间'],
  ['content', '内容'],
  ['title', '标题'],
  ['agentId', 'Agent'],
  ['relatedTaskId', '关联任务'],
]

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
    .option('--description <description>', '任务描述（自动创建为第一条评论）')
    .option('--description-file <path>', '从文件读取任务描述（长内容或含代码块时使用）')
    .option('--parent-task-id <id>', '父任务 ID', parsePositiveId)
    .action(
      withErrorHandling(
        async (opts: {
          repoId: number
          title: string
          description?: string
          descriptionFile?: string
          parentTaskId?: number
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
          const result = await serverApiCall('task/create', params)
          output(result, (data) => {
            formatTaskDetail(data as Record<string, unknown>, write)
          })
        },
      ),
    )

  // task list
  task
    .command('list')
    .description('列出任务')
    .option('--status <status>', '状态筛选 (open|closed)')
    .option('--repo-id <repo>', '项目 ID 筛选')
    .action(
      withErrorHandling(async (opts: { status?: string; repoId?: number }) => {
        const params: Record<string, unknown> = {}
        if (opts.status) params.status = opts.status
        if (opts.repoId) params.repoId = opts.repoId
        const result = await serverApiCall('task/list', params)
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          formatTable(items, TASK_LIST_COLUMNS, write)
        })
      }),
    )

  // task get
  task
    .command('get')
    .description('获取任务详情')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('task/get', { id: opts.id })
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>, write)
        })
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
        output(result, (data) => {
          const response = data as TaskSearchResponse
          if (response.items.length === 0) {
            write('(无结果)')
            return
          }
          for (const item of response.items) {
            write(`[#${item.task.id}](mention://task/${item.task.id}) ${item.task.title}`)
            write(item.match.parts.map((part) => part.text).join(''))
          }
        })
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
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>, write)
        })
      }),
    )

  // task update
  task
    .command('update')
    .description('更新任务')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .option('--title <title>', '新标题')
    .option('--description <desc>', '任务描述')
    .option('--description-file <path>', '从文件读取任务描述（长内容或含代码块时使用）')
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
          output(result, (data) => {
            formatTaskDetail(data as Record<string, unknown>, write)
          })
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
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>, write)
        })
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
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>, write)
        })
      }),
    )

  // task update-agents
  const updateAgents = task
    .command('update-agents')
    .description('管理已有 Agent 的状态、职责和成员关系')
    .requiredOption('--id <id>', '任务 ID', parseTaskId)
    .option('--pause <agents>', '停用在岗 Agent（逗号分隔）')
    .option('--resume <agents>', '恢复已停用 Agent（逗号分隔）')
    .option('--executor <agent>', '设置执行者')
    .option('--reviewer <agent>', '设置审查者')
    .option('--remove <agents>', '移除成员（逗号分隔）')
    .action(
      withErrorHandling(
        async (opts: {
          id: number
          pause?: string
          resume?: string
          executor?: string
          reviewer?: string
          remove?: string
        }) => {
          const resumeAgentIds = parseAgentList(opts.resume)
          const pauseAgentIds = parseAgentList(opts.pause)
          const removeAgentIds = parseAgentList(opts.remove)
          validateMembershipActions({
            resume: resumeAgentIds,
            pause: pauseAgentIds,
            remove: removeAgentIds,
          })
          const changes = [
            ...resumeAgentIds.map((agentId) => ({
              action: 'resume_agent' as const,
              agentId,
            })),
            ...(opts.executor
              ? [
                  {
                    action: 'assign_role' as const,
                    role: 'executor' as const,
                    toAgentId: Number(opts.executor),
                  },
                ]
              : []),
            ...(opts.reviewer
              ? [
                  {
                    action: 'assign_role' as const,
                    role: 'reviewer' as const,
                    toAgentId: Number(opts.reviewer),
                  },
                ]
              : []),
            ...pauseAgentIds.map((agentId) => ({
              action: 'pause_agent' as const,
              agentId,
            })),
            ...removeAgentIds.map((agentId) => ({
              action: 'remove_agent' as const,
              agentId,
            })),
          ]
          if (changes.length === 0) {
            throw new Error('至少指定一个 --pause / --resume / --executor / --reviewer / --remove')
          }
          const result = await serverApiCall('task/updateAgents', {
            id: opts.id,
            changes,
            ...currentAuthor(),
          })
          output(result, (data) => {
            formatTaskDetail(data as Record<string, unknown>, write)
          })
        },
      ),
    )

  updateAgents.addHelpText(
    'after',
    `\n说明：
  - 新增或分配 Agent 请在目标任务评论中 mention 该 Agent。
  - 所有选项可组合，并作为同一个原子 changes 事务提交。
  - 特权任务的当前在岗 executor 可跨任务管理，权限与 Boss 相同。
  - 父任务的 executor 可管理其直属子任务的成员。
  - 职责目标必须是本次变更完成后的任务成员。
  - 移除执行者或审查者时，必须在同一命令中完成职责交接。
  - 停用和恢复只改变运行状态，不改变职责。
  - 已关闭任务必须先 reopen。
  - 同一 Agent 不能在一次命令中同时 pause、resume 或 remove。

示例：
  beecodeai task update-agents --id T --pause code1
  beecodeai task update-agents --id T --resume code1
  beecodeai task update-agents --id T --executor code1 --reviewer review1
  beecodeai task update-agents --id T --resume code1 --executor code1 --reviewer code1 --remove old-a,old-b`,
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
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>, write)
        })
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
            formatTaskDetail(response.task, write)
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
        output(
          {
            items: events,
            ...(truncatedAfter === null ? {} : { truncatedAfterEventId: truncatedAfter }),
          },
          (data) => {
            const { items, truncatedAfterEventId } = data as {
              items: Record<string, unknown>[]
              truncatedAfterEventId?: number
            }
            if (items.length === 0) {
              write('(无事件)')
              return
            }
            for (const event of items) {
              write('---')
              formatDetail(event, EVENT_DETAIL_FIELDS, write)
            }
            if (truncatedAfterEventId !== undefined)
              write(
                `（已达单次输出上限 ${MAX_EVENTS} 条；可用 --from-id ${truncatedAfterEventId + 1} 继续读取）`,
              )
          },
        )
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
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>, write)
        })
      }),
    )
}

function validateMembershipActions(actions: Record<string, number[]>): void {
  const actionByAgent = new Map<number, string>()
  for (const [action, agentIds] of Object.entries(actions)) {
    for (const agentId of agentIds) {
      const previousAction = actionByAgent.get(agentId)
      if (previousAction) {
        throw new Error(`Agent ${agentId} 不能同时执行 ${previousAction} 和 ${action}`)
      }
      actionByAgent.set(agentId, action)
    }
  }
}
