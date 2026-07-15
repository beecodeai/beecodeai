/**
 * comment 子命令组 — 评论管理
 *
 * beecodeai comment list --task-id <id>
 * beecodeai comment create --task-id <id> --content <text>
 *
 * author_id / author_task_id 通过 requireAgentId/requireTaskId 注入
 * （优先环境变量，未设置时从 CWD workdir 路径推断）。
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp, truncate } from '../formatter'
import { apiCall, output, requireAgentId, requireTaskId, withErrorHandling } from '../shared'

const COMMENT_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  {
    header: 'AUTHOR',
    key: 'author_id',
    format: (v: unknown, row: Record<string, unknown>) => {
      const authorType = row.author_type
      if (v) return String(v)
      return authorType === 'human' ? '(Boss)' : '(unknown)'
    },
  },
  { header: 'CONTENT', key: 'content', format: (v: unknown) => truncate(String(v ?? ''), 60) },
  { header: 'CREATED', key: 'created_at', format: (v: unknown) => formatTimestamp(v) },
]

const COMMENT_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['repo_id', '项目'],
  ['task_id', '任务'],
  ['author_id', '作者'],
  ['author_type', '作者类型'],
  ['content', '内容'],
  ['created_at', '创建时间'],
]

export function registerCommentCommands(program: Command): void {
  const comment = program.command('comment').description('评论管理')

  // comment list
  comment
    .command('list')
    .description('列出评论')
    .requiredOption('--task-id <id>', 'Task ID')
    .option('--after-id <id>', '只显示此 ID 之后的评论')
    .action(
      withErrorHandling(async (opts: { taskId: string; afterId?: string }) => {
        const params: Record<string, unknown> = { task_id: opts.taskId }
        if (opts.afterId) {
          params.after_id = parseInt(opts.afterId, 10)
        }
        const result = await apiCall('comment/list', params)
        output(result, (data) => {
          formatTable(data as Record<string, unknown>[], COMMENT_LIST_COLUMNS)
        })
      }),
    )

  // comment create
  comment
    .command('create')
    .description('创建评论')
    .requiredOption('--task-id <id>', 'Task ID')
    .requiredOption('--content <content>', '评论内容')
    .option('--stage <stage>', '同时切换到指定阶段')
    .action(
      withErrorHandling(async (opts: { taskId: string; content: string; stage?: string }) => {
        const params: Record<string, unknown> = {
          task_id: opts.taskId,
          content: opts.content,
          author_id: requireAgentId(),
          author_type: 'agent' as const,
          author_task_id: requireTaskId(),
        }
        if (opts.stage) {
          params.stage = opts.stage
        }

        const result = await apiCall('comment/create', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, COMMENT_DETAIL_FIELDS)
        })
      }),
    )
}
