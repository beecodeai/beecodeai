/**
 * task 子命令组 — 任务管理
 *
 * beecodeai task create --repo-id <repo> --title <title> [--labels <label1>,<label2>]
 * beecodeai task list [--status open|closed] [--repo-id <repo>]
 * beecodeai task get --id <id>
 * beecodeai task update --id <id> [--title <title>] [--labels <label1>,<label2>]
 * beecodeai task reopen --id <id>
 * beecodeai task update-agents --id <id> [--add <a1,a2>] [--remove <a3,a4>]
 * beecodeai task update-label --id <id> [--add <l1,l2>] [--remove <l3,l4>]
 * beecodeai task update-stage --id <id> --stage <stage-id>
 * beecodeai task link --id <id> --related-id <related>
 * beecodeai task events --id <id> [--after-id <id>]
 *
 * 所有写命令自动从 BEECODEAI_AGENT_ID 注入 author_id + author_type='agent'
 * （CLI 是 Agent 专用，调用者身份由环境变量决定）。
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { apiCall, getAgentId, output, withErrorHandling } from '../shared'

/** 自动注入调用者身份（agent slug + agent 类型） */
function author(): { author_id: string; author_type: 'agent' } {
  return { author_id: getAgentId(), author_type: 'agent' }
}

const TASK_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'TITLE', key: 'title' },
  { header: 'STATUS', key: 'status' },
  {
    header: 'LABELS',
    key: 'labels',
    format: (v: unknown) => (Array.isArray(v) ? v.join(', ') : '-'),
  },
  {
    header: 'AGENTS',
    key: 'agent_ids',
    format: (v: unknown) => (Array.isArray(v) ? v.join(', ') : '-'),
  },
  { header: 'UPDATED', key: 'updated_at', format: (v: unknown) => formatTimestamp(v) },
]

const TASK_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['repo_id', '项目'],
  ['title', '标题'],
  ['status', '状态'],
  ['stage', '阶段'],
  ['labels', '标签'],
  ['agent_ids', 'Agent'],
  ['last_event_id', '最后事件ID'],
  ['created_at', '创建时间'],
  ['updated_at', '更新时间'],
  ['closed_at', '关闭时间'],
]

const EVENT_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['type', '类型'],
  ['task_id', '任务'],
  ['author_id', '作者'],
  ['author_type', '作者类型'],
  ['created_at', '时间'],
  ['content', '内容'],
  ['title', '标题'],
  ['old_title', '旧标题'],
  ['new_title', '新标题'],
  ['label', '标签'],
  ['add', '添加标签'],
  ['remove', '移除标签'],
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
    .option('--labels <labels>', '标签（逗号分隔）')
    .action(
      withErrorHandling(
        async (opts: { repoId: string; title: string; description?: string; labels?: string }) => {
          const params: Record<string, unknown> = {
            repo_id: opts.repoId,
            title: opts.title,
            ...author(),
          }
          if (opts.description) {
            params.description = opts.description
          }
          if (opts.labels) {
            params.labels = opts.labels.split(',').map((l: string) => l.trim())
          }
          const result = await apiCall('task/create', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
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
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
        })
      }),
    )

  // task update
  task
    .command('update')
    .description('更新任务')
    .requiredOption('--id <id>', '任务 ID')
    .option('--title <title>', '新标题')
    .option('--labels <labels>', '新标签（逗号分隔）')
    .action(
      withErrorHandling(async (opts: { id: string; title?: string; labels?: string }) => {
        const params: Record<string, unknown> = { id: opts.id, ...author() }
        if (opts.title) params.title = opts.title
        if (opts.labels) {
          params.labels = opts.labels.split(',').map((l: string) => l.trim())
        }
        const result = await apiCall('task/update', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
        })
      }),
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
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
        })
      }),
    )

  // task update-agents
  task
    .command('update-agents')
    .description('更新 Agent 分配（增量添加/移除）')
    .requiredOption('--id <id>', '任务 ID')
    .option('--add <agents>', '添加的 Agent（逗号分隔）')
    .option('--remove <agents>', '移除的 Agent（逗号分隔）')
    .action(
      withErrorHandling(async (opts: { id: string; add?: string; remove?: string }) => {
        const params: Record<string, unknown> = { id: opts.id, ...author() }
        if (opts.add) {
          params.add = opts.add.split(',').map((a: string) => a.trim())
        }
        if (opts.remove) {
          params.remove = opts.remove.split(',').map((a: string) => a.trim())
        }
        const result = await apiCall('task/updateAgents', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
        })
      }),
    )

  // task update-label
  task
    .command('update-label')
    .description('更新标签（增量添加/移除）')
    .requiredOption('--id <id>', '任务 ID')
    .option('--add <labels>', '添加的标签（逗号分隔）')
    .option('--remove <labels>', '移除的标签（逗号分隔）')
    .action(
      withErrorHandling(async (opts: { id: string; add?: string; remove?: string }) => {
        const params: Record<string, unknown> = { id: opts.id, ...author() }
        if (opts.add) {
          params.add = opts.add.split(',').map((l: string) => l.trim())
        }
        if (opts.remove) {
          params.remove = opts.remove.split(',').map((l: string) => l.trim())
        }
        const result = await apiCall('task/updateLabel', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
        })
      }),
    )

  // task update-stage
  task
    .command('update-stage')
    .description('更新阶段')
    .requiredOption('--id <id>', '任务 ID')
    .requiredOption('--stage <stage>', '阶段 slug（传 null 清除阶段）')
    .action(
      withErrorHandling(async (opts: { id: string; stage: string }) => {
        const params: Record<string, unknown> = {
          id: opts.id,
          stage: opts.stage === 'null' ? null : opts.stage,
          ...author(),
        }
        const result = await apiCall('task/updateStage', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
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
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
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
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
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
}
