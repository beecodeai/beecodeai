/**
 * comment 子命令组 — 评论管理
 *
 * beecodeai comment list --task-id <id>
 * beecodeai comment create --task-id <id> --content <text>
 *
 * authorId / authorTaskId 通过 requireAgentId/requireTaskId 注入
 * （优先环境变量，未设置时从 CWD workdir 路径推断）。
 */

import { readFileSync } from 'node:fs'

import type { Command } from 'commander'
import { isWorkflowAction } from '../../services/task-workflow'
import { formatCommentCreateResult, formatTable, formatTimestamp, truncate } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parseTaskId } from '../runtime-services'

const COMMENT_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  {
    header: 'AUTHOR',
    key: 'authorId',
    format: (v: unknown, row: Record<string, unknown>) => {
      const authorType = row.authorType
      if (v) return String(v)
      return authorType === 'human' ? '(Boss)' : '(unknown)'
    },
  },
  { header: 'CONTENT', key: 'content', format: (v: unknown) => truncate(String(v ?? ''), 60) },
  { header: 'CREATED', key: 'createdAt', format: (v: unknown) => formatTimestamp(v) },
]

export function registerCommentCommands(program: Command, services: CliCommandServices): void {
  const { output, requireAgentId, requireTaskId, serverApiCall, withErrorHandling, write } =
    services
  const comment = addPublicCommand(program, 'comment')

  // comment list
  comment
    .command('list')
    .description('列出评论')
    .requiredOption('--task-id <id>', 'Task ID', parseTaskId)
    .option('--after-id <id>', '只显示此 ID 之后的评论')
    .action(
      withErrorHandling(async (opts: { taskId: number; afterId?: string }) => {
        const params: Record<string, unknown> = { taskId: opts.taskId }
        if (opts.afterId) {
          params.afterEventId = parseInt(opts.afterId, 10)
        }
        const result = await serverApiCall('comment/list', params)
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          formatTable(items, COMMENT_LIST_COLUMNS, write)
        })
      }),
    )

  // comment create
  comment
    .command('create')
    .description('创建评论')
    .requiredOption('--task-id <id>', 'Task ID', parseTaskId)
    .option('--content <content>', '评论内容（短内容）')
    .option('--content-file <path>', '从文件读取评论内容（长内容或含代码块时使用）')
    .option(
      '--workflow-action <action>',
      '提交 Workflow 动作（reviewing blocking 用 request-changes；方案或需求需重议才用 rediscuss；特权开关仅 Boss UI 可用）',
    )
    .action(
      withErrorHandling(
        async (opts: {
          taskId: number
          content?: string
          contentFile?: string
          workflowAction?: string
        }) => {
          if ((opts.content === undefined) === (opts.contentFile === undefined)) {
            throw new Error('必须且只能指定 --content 或 --content-file')
          }
          if (opts.workflowAction && !isWorkflowAction(opts.workflowAction)) {
            throw new Error(`未知 Workflow 动作: ${opts.workflowAction}`)
          }
          if (
            opts.workflowAction === 'enter-privileged' ||
            opts.workflowAction === 'exit-privileged'
          ) {
            throw new Error('特权模式只能由 Boss 在任务界面操作')
          }
          const content =
            opts.contentFile === undefined
              ? (opts.content as string)
              : readFileSync(opts.contentFile, 'utf8')
          const params: Record<string, unknown> = {
            taskId: opts.taskId,
            content,
            authorId: requireAgentId(),
            authorType: 'agent' as const,
            authorTaskId: requireTaskId(),
          }
          if (opts.workflowAction) {
            params.workflowAction = opts.workflowAction
          }

          const result = await serverApiCall('comment/create', params)
          output(result, (data) => {
            formatCommentCreateResult(data as Record<string, unknown>, write)
          })
        },
      ),
    )
}
