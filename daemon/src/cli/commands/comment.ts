/**
 * comment 子命令组 — 评论管理
 *
 * beecodeai comment list --task-id <id>
 * beecodeai comment create --task-id <id> --content <text>
 *
 * author_id / author_task_id 通过 requireAgentId/requireTaskId 注入
 * （优先环境变量，未设置时从 CWD workdir 路径推断）。
 */

import { readFileSync } from 'node:fs'

import type { Command } from 'commander'
import { isWorkflowAction } from '../../services/task-workflow'
import { formatCommentCreateResult, formatTable, formatTimestamp, truncate } from '../formatter'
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
    .option('--content <content>', '评论内容（短内容）')
    .option('--content-file <path>', '从文件读取评论内容（长内容或含代码块时使用）')
    .option('--stage <stage>', '同时切换到指定阶段')
    .option(
      '--workflow-action <action>',
      '提交 Workflow 动作（propose/request-revision/approve-proposal/request-review/request-changes/approve-for-acceptance/reject/accept/rediscuss）',
    )
    .action(
      withErrorHandling(
        async (opts: {
          taskId: string
          content?: string
          contentFile?: string
          stage?: string
          workflowAction?: string
        }) => {
          if ((opts.content === undefined) === (opts.contentFile === undefined)) {
            throw new Error('必须且只能指定 --content 或 --content-file')
          }
          if (opts.stage && opts.workflowAction) {
            throw new Error('--stage 与 --workflow-action 不能同时指定')
          }
          if (opts.workflowAction && !isWorkflowAction(opts.workflowAction)) {
            throw new Error(`未知 Workflow 动作: ${opts.workflowAction}`)
          }
          const content =
            opts.contentFile === undefined
              ? (opts.content as string)
              : readFileSync(opts.contentFile, 'utf8')
          const params: Record<string, unknown> = {
            task_id: opts.taskId,
            content,
            author_id: requireAgentId(),
            author_type: 'agent' as const,
            author_task_id: requireTaskId(),
          }
          if (opts.stage) {
            params.stage = opts.stage
          }
          if (opts.workflowAction) {
            params.workflow_action = opts.workflowAction
          }

          const result = await apiCall('comment/create', params)
          output(result, (data) => {
            formatCommentCreateResult(data as Record<string, unknown>)
          })
        },
      ),
    )
}
