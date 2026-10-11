/**
 * comment 子命令组 — 评论管理
 *
 * beecodeai comment list --task-id <id>
 * beecodeai comment create [--task-id <id>] --content <text>
 *
 * authorId / authorTaskId 通过 requireAgentId/requireTaskId 注入
 * （优先环境变量，未设置时从 CWD workdir 路径推断）。
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import type { Command } from 'commander'
import { isWorkflowAction } from '../../services/task-workflow'
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parseTaskId } from '../runtime-services'

const COMMENT_LIST_FIELDS = [
  'id',
  'authorId',
  'authorType',
  'authorDisplayName',
  'createdAt',
] as const

/** comment list 客户端过滤：与已移除的 server comment/list 类型枚举一致。 */
const COMMENT_LIST_TYPES = new Set([
  'comment',
  'auto_follow_up',
  'pull_request_merged',
  'workflow_action',
])

export const COMMENT_CREATE_FIELDS = [
  'id',
  'taskId',
  'authorId',
  'authorType',
  'createdAt',
  'workflowAction',
  'oldStage',
  'newStage',
  'agentChanges',
  'reactionToEventId',
] as const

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

/** 回复屏障命中时暂存草稿的路径；tmp/ 在任意层级被 .gitignore 忽略。 */
function heldReplyDraftPath(cwd: string, taskId: number): string {
  return join(cwd, 'tmp', `held-reply-${taskId}.md`)
}

export function registerCommentCommands(program: Command, services: CliCommandServices): void {
  const {
    output,
    requireAgentId,
    requireTaskId,
    requireSessionId,
    serverApiCall,
    daemonApiCall,
    withErrorHandling,
    write,
  } = services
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
        const result = await serverApiCall('task/getEvents', params)
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          const comments = items.filter((item) => COMMENT_LIST_TYPES.has(String(item.type)))
          return { items: pickList(comments, COMMENT_LIST_FIELDS) }
        })
      }),
    )

  // comment create
  comment
    .command('create')
    .description('创建评论；可在同一条评论里提交成员/职责指令')
    .option('--task-id <id>', 'Task ID（默认当前任务）', parseTaskId)
    .option('--content <content>', '评论内容（短内容）')
    .option('--content-file <path>', '从文件读取评论内容（长内容或含代码块时使用）')
    .option(
      '--reaction-to <eventId>',
      '轻回复某条任务事件（推荐 emoji，最多 8 字节；不能回复轻回复或任务创建事件；长度与目标类型由 server 校验）',
    )
    .option(
      '--workflow-action <action>',
      '提交 Workflow 动作（reviewing blocking 用 request-changes；方案或需求需重议才用 rediscuss；特权开关仅在客户端界面由负责人操作）',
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
        '  - 显式成员/职责指令（--executor/--reviewer/--pause/--resume/--remove）仅负责人、特权任务在岗 executor、父任务 executor 对直属子任务可用；普通成员加新成员用正文 @。',
      ].join('\n'),
    )
    .action(
      withErrorHandling(
        async (opts: {
          taskId?: number
          content?: string
          contentFile?: string
          workflowAction?: string
          executor?: string
          reviewer?: string
          pause?: string
          resume?: string
          remove?: string
          reactionTo?: string
        }) => {
          const taskId = opts.taskId ?? requireTaskId()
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
            throw new Error(`未知 Workflow 动作: ${opts.workflowAction}`)
          }
          if (
            opts.workflowAction === 'enter-privileged' ||
            opts.workflowAction === 'exit-privileged'
          ) {
            throw new Error('特权模式只能在客户端界面由负责人操作')
          }
          if (
            opts.reactionTo !== undefined &&
            (opts.workflowAction !== undefined ||
              opts.executor !== undefined ||
              opts.reviewer !== undefined ||
              opts.pause !== undefined ||
              opts.resume !== undefined ||
              opts.remove !== undefined)
          ) {
            throw new Error('--reaction-to 不能与流程动作或成员指令同时使用')
          }
          const content =
            opts.contentFile === undefined
              ? (opts.content ?? '')
              : readFileSync(opts.contentFile, 'utf8')
          const params: Record<string, unknown> = {
            taskId,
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
          if (opts.reactionTo !== undefined) {
            const reactionToEventId = Number.parseInt(opts.reactionTo, 10)
            if (!Number.isSafeInteger(reactionToEventId) || reactionToEventId <= 0)
              throw new Error('--reaction-to 必须是正整数事件 ID')
            params.reactionToEventId = reactionToEventId
          }

          // 回复读取屏障：只拦「纯评论回复」——非 reaction、无 workflow action / 成员变更副作用、
          // 有正文、目标为本任务。带副作用的发布不是「重复回复」，若被草稿机制拦下会静默丢掉阶段
          // 推进/成员变更，因此照常发布。命中时 daemon 已把他人未读事件投递给本次 CLI 结果
          //（steer 只提示、queue 带正文），CLI 落草稿不发布。
          const isReaction = opts.reactionTo !== undefined
          const hasPublishSideEffect = opts.workflowAction !== undefined || agentChanges.length > 0
          if (
            !isReaction &&
            !hasPublishSideEffect &&
            content.trim().length > 0 &&
            taskId === requireTaskId()
          ) {
            const sessionId = requireSessionId()
            const unread = (await daemonApiCall('daemon/session/readUnread', { sessionId })) as {
              text?: unknown
              count?: unknown
              injectedCount?: unknown
              throughEventId?: unknown
            }
            const count = typeof unread.count === 'number' ? unread.count : 0
            if (count > 0) {
              const text = typeof unread.text === 'string' ? unread.text : ''
              const injectedCount =
                typeof unread.injectedCount === 'number' ? unread.injectedCount : 0
              const throughEventId =
                typeof unread.throughEventId === 'number' ? unread.throughEventId : 0
              const draftPath = heldReplyDraftPath(services.runtime.cwd || process.cwd(), taskId)
              mkdirSync(dirname(draftPath), { recursive: true })
              writeFileSync(draftPath, content, 'utf8')
              const detail =
                text.length > 0
                  ? `你的评论未发布：有 ${count} 条你还没读的更新（最新 #${throughEventId}），正文见下。`
                  : `你的评论未发布：有 ${count} 条更新已投递到你的会话（最新 #${throughEventId}），请先读后再决定是否还要发。`
              const instruction = `内容已存为草稿 ${draftPath}；请先读完这些更新，再判断这条评论是否仍然成立、且有别人还没说过的增量信息——只有两者都满足，才删掉重复部分后用 --content-file 发送；不成立则改完再发或删掉，没有增量则用 --reaction-to 轻回复闭环。`
              if (services.runtime.json) {
                write(
                  JSON.stringify(
                    { status: 'held', count, injectedCount, throughEventId, draftPath, text },
                    null,
                    2,
                  ),
                )
              } else {
                write(`${detail}${instruction}`)
                if (text) write(text)
              }
              return
            }
          }

          const result = await serverApiCall('comment/create', params)
          output(result, (data) =>
            pickFields(data as Record<string, unknown>, COMMENT_CREATE_FIELDS),
          )
          if (opts.contentFile) {
            const draftPath = heldReplyDraftPath(services.runtime.cwd || process.cwd(), taskId)
            if (resolve(opts.contentFile) === resolve(draftPath)) {
              try {
                rmSync(draftPath, { force: true })
              } catch {
                // 草稿是临时件；清理失败不影响已发布结果。
              }
            }
          }
          if (!services.runtime.json) {
            write(
              '提示：评论已发出，不代表turn结束，不要停下来等回复；若还有可做的工作且无需等待确认的，立即继续执行。',
            )
          }
        },
      ),
    )
}
