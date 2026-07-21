/**
 * task 子命令组 — 任务管理
 *
 * beecodeai task create --repo-id <repo> --title <title>
 * beecodeai task list [--status open|closed] [--repo-id <repo>]
 * beecodeai task get --id <id>
 * beecodeai task update --id <id> [--title <title>]
 * beecodeai task close --id <id> [--permanent]
 * beecodeai task reopen --id <id>
 * beecodeai task update-agents --id <id> [--add <a1,a2>] [--remove <a3,a4>]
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
            formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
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
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
        })
      }),
    )

  // task update-agents
  task
    .command('update-agents')
    .description('更新 Agent 分配（新增/暂停/移除）')
    .requiredOption('--id <id>', '任务 ID')
    .option('--add <agents>', '添加/恢复的 Agent（逗号分隔）')
    .option('--pause <agents>', '暂停的 Agent（逗号分隔）')
    .option('--remove <agents>', '彻底移除的 Agent（逗号分隔）')
    .action(
      withErrorHandling(
        async (opts: { id: string; add?: string; pause?: string; remove?: string }) => {
          const params: Record<string, unknown> = { id: opts.id, ...author() }
          if (opts.add) {
            params.add = opts.add.split(',').map((a: string) => a.trim())
          }
          if (opts.pause) {
            params.pause = opts.pause.split(',').map((a: string) => a.trim())
          }
          if (opts.remove) {
            params.remove = opts.remove.split(',').map((a: string) => a.trim())
          }
          const result = await apiCall('task/updateAgents', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
          })
        },
      ),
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

  // task trigger
  task
    .command('trigger')
    .description('手动触发重复任务（创建下一个实例）')
    .requiredOption('--id <id>', '任务 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await apiCall('task/trigger', { id: opts.id, ...author() })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, TASK_DETAIL_FIELDS)
        })
      }),
    )
}
