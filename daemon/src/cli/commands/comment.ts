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

type CommentAgentChange =
  | { action: 'assign_role'; role: 'executor' | 'reviewer'; toAgentId: number }
  | { action: 'pause_agent' | 'resume_agent' | 'remove_agent'; agentId: number }

function parseAgentId(value: string, label: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${label} 必须是正整数 Agent ID`)
  return id
}

function parseAgentIdList(value: string | undefined): number[] {
  if (!value) return []
  return value.split(',').map((item) => parseAgentId(item.trim(), 'Agent ID'))
}

/** 把 comment create 的成员参数组装成 agentChanges；同一 Agent 只能有一个成员动作。 */
function buildCommentAgentChanges(opts: {
  executor?: string
  reviewer?: string
  pause?: string
  resume?: string
  remove?: string
}): CommentAgentChange[] {
  const roles: CommentAgentChange[] = []
  if (opts.executor !== undefined)
    roles.push({
      action: 'assign_role',
      role: 'executor',
      toAgentId: parseAgentId(opts.executor, '--executor'),
    })
  if (opts.reviewer !== undefined)
    roles.push({
      action: 'assign_role',
      role: 'reviewer',
      toAgentId: parseAgentId(opts.reviewer, '--reviewer'),
    })
  const membership = [
    ...parseAgentIdList(opts.pause).map((agentId) => ({ action: 'pause_agent' as const, agentId })),
    ...parseAgentIdList(opts.resume).map((agentId) => ({
      action: 'resume_agent' as const,
      agentId,
    })),
    ...parseAgentIdList(opts.remove).map((agentId) => ({
      action: 'remove_agent' as const,
      agentId,
    })),
  ]
  const seen = new Map<number, string>()
  for (const change of membership) {
    const previous = seen.get(change.agentId)
    if (previous)
      throw new Error(`Agent ${change.agentId} 不能同时执行 ${previous} 和 ${change.action}`)
    seen.set(change.agentId, change.action)
  }
  return [...roles, ...membership]
}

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
    .description('创建评论；可在同一条评论里提交成员/职责指令')
    .requiredOption('--task-id <id>', 'Task ID', parseTaskId)
    .option('--content <content>', '评论内容（短内容）')
    .option('--content-file <path>', '从文件读取评论内容（长内容或含代码块时使用）')
    .option(
      '--workflow-action <action>',
      '提交 Workflow 动作（reviewing blocking 用 request-changes；方案或需求需重议才用 rediscuss；特权开关仅 Boss UI 可用）',
    )
    .option('--executor <agentId>', '设执行者')
    .option('--reviewer <agentId>', '设审查者')
    .option('--pause <agentIds>', '停用成员（逗号分隔）')
    .option('--resume <agentIds>', '恢复成员（逗号分隔）')
    .option('--remove <agentIds>', '移除成员（逗号分隔）')
    .addHelpText(
      'after',
      [
        '',
        '说明：',
        '  - 成员/职责指令与评论在同一事务生效；纯成员操作可省略正文。',
        '  - 正文 @ Agent 加入新成员（@ 会立即分配执行）；加成员请在评论里 @。',
        '  - 显式成员/职责指令（--executor/--reviewer/--pause/--resume/--remove）仅 Boss、特权任务在岗 executor、父任务 executor 对直属子任务可用；普通成员加新成员用正文 @。',
      ].join('\n'),
    )
    .action(
      withErrorHandling(
        async (opts: {
          taskId: number
          content?: string
          contentFile?: string
          workflowAction?: string
          executor?: string
          reviewer?: string
          pause?: string
          resume?: string
          remove?: string
        }) => {
          if (opts.content !== undefined && opts.contentFile !== undefined) {
            throw new Error('不能同时指定 --content 和 --content-file')
          }
          const agentChanges = buildCommentAgentChanges(opts)
          if (
            opts.content === undefined &&
            opts.contentFile === undefined &&
            agentChanges.length === 0
          ) {
            throw new Error(
              '必须指定 --content/--content-file，或至少一个成员参数（--executor/--reviewer/--pause/--resume/--remove）',
            )
          }
          if (opts.workflowAction && !isWorkflowAction(opts.workflowAction)) {
            throw new Error('未知 Workflow 动作: ' + opts.workflowAction)
          }
          if (
            opts.workflowAction === 'enter-privileged' ||
            opts.workflowAction === 'exit-privileged'
          ) {
            throw new Error('特权模式只能由 Boss 在任务界面操作')
          }
          const content =
            opts.contentFile === undefined
              ? (opts.content ?? '')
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
          if (agentChanges.length > 0) {
            params.agentChanges = agentChanges
          }

          const result = await serverApiCall('comment/create', params)
          output(result, (data) => {
            formatCommentCreateResult(data as Record<string, unknown>, write)
          })
        },
      ),
    )
}
