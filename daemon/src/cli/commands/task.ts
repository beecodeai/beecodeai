/**
 * task 子命令组 — 任务管理
 *
 * beecodeai task create --repo-id <repo> --title <title>
 * beecodeai task list [--status open|closed] [--repo-id <repo>]
 * beecodeai task get --id <id>
 * beecodeai task update --id <id> [--title <title>]
 * beecodeai task close --id <id> [--permanent]
 * beecodeai task reopen --id <id>
 * beecodeai task auto-follow-up --id <id> --disable
 * beecodeai task update-agents --id <id> [--pause <a1>] [--resume <a2>]
 *   [--executor <a2>] [--reviewer <a3>] [--remove <a4,a5>]
 * beecodeai task update-stage --id <id> --stage <stage-id>
 * beecodeai task link --id <id> --related-id <related>
 * beecodeai task events --id <id> [--after-id <id>]
 * beecodeai task trigger --id <id>
 *
 * 所有写命令通过 requireAgentId/requireTaskId 注入 author_id + author_type='agent'
 * （优先 BEECODEAI_AGENT_ID/BEECODEAI_TASK_ID 环境变量，未设置时从 CWD workdir 路径推断）。
 */

import { readFileSync } from 'node:fs'

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { apiCall, output, requireAgentId, requireTaskId, withErrorHandling } from '../shared'

/** 自动注入调用者身份（agent slug + agent 类型 + 当前 Task 上下文） */
function author(): { author_id: string; author_type: 'agent'; author_task_id: string } {
  return {
    author_id: requireAgentId(),
    author_type: 'agent',
    author_task_id: requireTaskId(),
  }
}

const TASK_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'TITLE', key: 'title' },
  { header: 'STATUS', key: 'status' },
  { header: 'STAGE', key: 'stage' },
  {
    header: 'ACTIVE',
    key: 'agent_ids',
    format: (v: unknown) => (Array.isArray(v) ? String(v.length) : '0'),
  },
  {
    header: 'PAUSED',
    key: 'paused_agent_ids',
    format: (v: unknown) => (Array.isArray(v) ? String(v.length) : '0'),
  },
  { header: 'UPDATED', key: 'updated_at', format: (v: unknown) => formatTimestamp(v) },
]

const TASK_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['repo_id', '项目'],
  ['title', '标题'],
  ['status', '状态'],
  ['stage', '阶段'],
  ['auto_follow_up_enabled', '自动跟进'],
  ['last_event_id', '最后事件ID'],
  ['created_at', '创建时间'],
  ['updated_at', '更新时间'],
  ['closed_at', '关闭时间'],
]

const TASK_AGENT_COLUMNS = [
  { header: 'AgentID', key: 'agent_id' },
  { header: '状态', key: 'status' },
  { header: '角色', key: 'roles' },
]

export function formatTaskDetail(task: Record<string, unknown>): void {
  formatDetail(task, TASK_DETAIL_FIELDS)
  console.log('')
  formatTaskAgents(task)
}

function formatTaskAgents(task: Record<string, unknown>): void {
  const active = Array.isArray(task.agent_ids) ? task.agent_ids.filter(isString) : []
  const paused = Array.isArray(task.paused_agent_ids) ? task.paused_agent_ids.filter(isString) : []
  const executor = typeof task.executor_agent_id === 'string' ? task.executor_agent_id : null
  const reviewer = typeof task.reviewer_agent_id === 'string' ? task.reviewer_agent_id : null
  const memberIds = new Set([...active, ...paused])
  const invalidRoleAgentIds = [...new Set([executor, reviewer].filter(isString))].filter(
    (agentId) => !memberIds.has(agentId),
  )
  const rows = [
    ...active.map((agentId) => taskAgentRow(agentId, '在岗', executor, reviewer)),
    ...paused.map((agentId) => taskAgentRow(agentId, '待命', executor, reviewer)),
    ...invalidRoleAgentIds.map((agentId) =>
      taskAgentRow(agentId, '异常（非成员）', executor, reviewer),
    ),
  ]

  if (rows.length === 0) {
    console.log('AgentID  状态  角色')
    console.log('(无成员)')
    return
  }
  formatTable(rows, TASK_AGENT_COLUMNS)
}

function taskAgentRow(
  agentId: string,
  status: '在岗' | '待命' | '异常（非成员）',
  executor: string | null,
  reviewer: string | null,
): Record<string, unknown> {
  const roles: string[] = []
  if (agentId === executor) roles.push('执行者')
  if (agentId === reviewer) roles.push('审查者')
  return { agent_id: agentId, status, roles: roles.join('+') || '-' }
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function parseAgentList(value: string | undefined): string[] {
  if (!value) return []
  const agentIds = value.split(',').map((agentId) => agentId.trim())
  if (agentIds.some((agentId) => agentId.length === 0)) {
    throw new Error('AgentID 不能为空')
  }
  return agentIds
}

const EVENT_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['type', '类型'],
  ['task_id', '任务'],
  ['author_id', '作者'],
  ['author_type', '作者类型'],
  ['created_at', '时间'],
  ['content', '内容'],
  ['title', '标题'],
  ['agent_id', 'Agent'],
  ['related_task_id', '关联任务'],
]

export function registerTaskCommands(program: Command): void {
  const task = program.command('task').description('任务管理')

  // task create
  task
    .command('create')
    .description('创建任务')
    .requiredOption('--repo-id <repo>', '项目 ID')
    .requiredOption('--title <title>', '任务标题')
    .option('--description <description>', '任务描述（自动创建为第一条评论）')
    .option('--description-file <path>', '从文件读取任务描述（长内容或含代码块时使用）')
    .action(
      withErrorHandling(
        async (opts: {
          repoId: string
          title: string
          description?: string
          descriptionFile?: string
        }) => {
          if (opts.description !== undefined && opts.descriptionFile !== undefined) {
            throw new Error('不能同时指定 --description 和 --description-file')
          }
          const description = opts.descriptionFile
            ? readFileSync(opts.descriptionFile, 'utf8')
            : opts.description
          const params: Record<string, unknown> = {
            repo_id: opts.repoId,
            title: opts.title,
            ...author(),
          }
          if (description !== undefined) {
            params.description = description
          }
          const result = await apiCall('task/create', params)
          output(result, (data) => {
            formatTaskDetail(data as Record<string, unknown>)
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
      withErrorHandling(async (opts: { status?: string; repoId?: string }) => {
        const params: Record<string, unknown> = {}
        if (opts.status) params.status = opts.status
        if (opts.repoId) params.repo_id = opts.repoId
        const result = await apiCall('task/list', params)
        output(result, (data) => {
          formatTable(data as Record<string, unknown>[], TASK_LIST_COLUMNS)
        })
      }),
    )

  // task get
  task
    .command('get')
    .description('获取任务详情')
    .requiredOption('--id <id>', '任务 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await apiCall('task/get', { id: opts.id })
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>)
        })
      }),
    )

  // task close
  task
    .command('close')
    .description('关闭任务')
    .requiredOption('--id <id>', '任务 ID')
    .option('--permanent', '永久关闭重复任务（不再自动创建下一个实例）')
    .action(
      withErrorHandling(async (opts: { id: string; permanent?: boolean }) => {
        const params: Record<string, unknown> = { id: opts.id, ...author() }
        if (opts.permanent) {
          params.permanent = true
        }
        const result = await apiCall('task/close', params)
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>)
        })
      }),
    )

  // task update
  task
    .command('update')
    .description('更新任务')
    .requiredOption('--id <id>', '任务 ID')
    .option('--title <title>', '新标题')
    .option('--description <desc>', '任务描述')
    .option('--description-file <path>', '从文件读取任务描述（长内容或含代码块时使用）')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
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
          const params: Record<string, unknown> = { id: opts.id, ...author() }
          if (opts.title) params.title = opts.title
          if (description !== undefined) params.description = description
          const result = await apiCall('task/update', params)
          output(result, (data) => {
            formatTaskDetail(data as Record<string, unknown>)
          })
        },
      ),
    )

  // task reopen
  task
    .command('reopen')
    .description('重新打开任务')
    .requiredOption('--id <id>', '任务 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await apiCall('task/reopen', { id: opts.id, ...author() })
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>)
        })
      }),
    )

  // task auto-follow-up
  task
    .command('auto-follow-up')
    .description('以 reviewer 身份关闭任务自动跟进')
    .requiredOption('--id <id>', '任务 ID')
    .requiredOption('--disable', '关闭自动跟进')
    .action(
      withErrorHandling(async (opts: { id: string; disable: boolean }) => {
        const result = await apiCall('task/updateAutoFollowUp', {
          id: opts.id,
          enabled: false,
          ...author(),
        })
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>)
        })
      }),
    )

  // task update-agents
  const updateAgents = task
    .command('update-agents')
    .description('管理已有 Agent 的状态、职责和成员关系')
    .requiredOption('--id <id>', '任务 ID')
    .option('--pause <agents>', '暂停在岗 Agent（逗号分隔）')
    .option('--resume <agents>', '恢复待命 Agent（逗号分隔）')
    .option('--executor <agent>', '设置执行者')
    .option('--reviewer <agent>', '设置审查者')
    .option('--remove <agents>', '移除成员（逗号分隔）')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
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
            ...resumeAgentIds.map((agent_id) => ({
              action: 'resume_agent' as const,
              agent_id,
            })),
            ...(opts.executor
              ? [
                  {
                    action: 'assign_role' as const,
                    role: 'executor' as const,
                    to_agent_id: opts.executor,
                  },
                ]
              : []),
            ...(opts.reviewer
              ? [
                  {
                    action: 'assign_role' as const,
                    role: 'reviewer' as const,
                    to_agent_id: opts.reviewer,
                  },
                ]
              : []),
            ...pauseAgentIds.map((agent_id) => ({
              action: 'pause_agent' as const,
              agent_id,
            })),
            ...removeAgentIds.map((agent_id) => ({
              action: 'remove_agent' as const,
              agent_id,
            })),
          ]
          if (changes.length === 0) {
            throw new Error('至少指定一个 --pause / --resume / --executor / --reviewer / --remove')
          }
          const result = await apiCall('task/updateAgents', {
            id: opts.id,
            changes,
            ...author(),
          })
          output(result, (data) => {
            formatTaskDetail(data as Record<string, unknown>)
          })
        },
      ),
    )

  updateAgents.addHelpText(
    'after',
    `\n说明：
  - 新增或分配 Agent 请在目标任务评论中 mention 该 Agent。
  - 所有选项可组合，并作为同一个原子 changes 事务提交。
  - 职责目标必须是本次变更完成后的任务成员。
  - 移除执行者或审查者时，必须在同一命令中完成职责交接。
  - 暂停和恢复只改变运行状态，不改变职责。
  - 已关闭任务必须先 reopen。
  - 同一 Agent 不能在一次命令中同时 pause、resume 或 remove。

示例：
  beecodeai task update-agents --id T --pause code1
  beecodeai task update-agents --id T --resume code1
  beecodeai task update-agents --id T --executor code1 --reviewer review1
  beecodeai task update-agents --id T --resume code1 --executor code1 --reviewer code1 --remove old-a,old-b`,
  )

  // task update-stage
  task
    .command('update-stage')
    .description('更新阶段')
    .requiredOption('--id <id>', '任务 ID')
    .requiredOption('--stage <stage>', '阶段 slug（传 null 清除阶段）')
    .option('--comment <text>', '自定义评论（覆盖阶段的 auto_comment）')
    .action(
      withErrorHandling(async (opts: { id: string; stage: string; comment?: string }) => {
        const params: Record<string, unknown> = {
          id: opts.id,
          stage: opts.stage === 'null' ? null : opts.stage,
          ...author(),
        }
        if (opts.comment) {
          params.comment = opts.comment
        }
        const result = await apiCall('task/updateStage', params)
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>)
        })
      }),
    )

  // task link
  task
    .command('link')
    .description('关联任务')
    .requiredOption('--id <id>', '任务 ID')
    .requiredOption('--related-id <related>', '关联的任务 ID')
    .action(
      withErrorHandling(async (opts: { id: string; relatedId: string }) => {
        const result = await apiCall('task/link', {
          id: opts.id,
          related_task_id: opts.relatedId,
          ...author(),
        })
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>)
        })
      }),
    )

  // task copy
  task
    .command('copy')
    .description('复制任务到另一个代码库（复制标题和评论，关闭旧任务，双向链接）')
    .requiredOption('--id <id>', '任务 ID')
    .requiredOption('--target-repo-id <repo>', '目标项目 ID')
    .action(
      withErrorHandling(async (opts: { id: string; targetRepoId: string }) => {
        const result = await apiCall('task/copy', {
          id: opts.id,
          target_repo_id: opts.targetRepoId,
          ...author(),
        })
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>)
        })
      }),
    )

  // task events
  task
    .command('events')
    .description('查看任务事件')
    .requiredOption('--id <id>', '任务 ID')
    .option('--after-id <id>', '只显示此 ID 之后的事件')
    .action(
      withErrorHandling(async (opts: { id: string; afterId?: string }) => {
        const params: Record<string, unknown> = { task_id: opts.id }
        if (opts.afterId) {
          params.after_id = parseInt(opts.afterId, 10)
        }
        const result = await apiCall('task/getEvents', params)
        output(result, (data) => {
          const events = data as Record<string, unknown>[]
          if (events.length === 0) {
            console.log('(无事件)')
            return
          }
          for (const event of events) {
            console.log('---')
            formatDetail(event, EVENT_DETAIL_FIELDS)
          }
        })
      }),
    )

  // task trigger
  task
    .command('trigger')
    .description('手动触发重复任务（创建下一个实例）')
    .requiredOption('--id <id>', '任务 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await apiCall('task/trigger', { id: opts.id, ...author() })
        output(result, (data) => {
          formatTaskDetail(data as Record<string, unknown>)
        })
      }),
    )
}

function validateMembershipActions(actions: Record<string, string[]>): void {
  const actionByAgent = new Map<string, string>()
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
