/**
 * comment 子命令组 — 评论管理
 *
 * beecodeai comment create [--task-id <id>] --content <text>
 * beecodeai comment create --attach <Markdown 链接/图片，地址是本地文件>
 *
 * authorId / authorTaskId 通过 requireAgentId/requireTaskId 注入
 * （优先环境变量，未设置时从 CWD workdir 路径推断）。
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import type { Command } from 'commander'
import { lexer, walkTokens } from 'marked'
import { assertUploadableAttachment, uploadAttachment } from '../attachment-transfer'
import { pickFields } from '../formatter'
import { buildMarkdownReference } from '../markdown-reference'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, cliError, invalidParams, parseTaskId } from '../runtime-services'

// 投影字段：作者恒为执行本命令的 Agent（authorId/authorType 零信息），createdAt 对下一步无用。
export const COMMENT_CREATE_FIELDS = [
  'id',
  'taskId',
  'created',
  'workflowAction',
  'oldStage',
  'newStage',
  'agentChanges',
  'reactionToEventId',
] as const

/** 原来拼在输出末尾的提示；逐字保留（去掉字段化后重复的"提示："前缀）。 */
export const COMMENT_CREATE_REMINDER =
  '评论已发出，不代表turn结束，不要停下来等回复；若还有可做的工作且无需等待确认的，立即继续执行。'

/** 提交呈报时说明审查方式；accept 说明审查通过（被审是提案才提示确认门槛）；@ 用户的呈报说明这是一条呈报。 */
function commentScenarioHint(result: Record<string, unknown>, hasUserMention: boolean): string {
  const action = result.workflowAction
  if (action === 'proposal' || action === 'acceptance')
    return '已呈报；reviewer accept（没有独立 reviewer 时自己 accept）即为审查通过。呈报内容有更新时完整重发，不要只在评论里补充。'
  // 被审的是提案才提示确认门槛；验收/汇报只说明审查通过。
  if (action === 'accept')
    return result.reactionToWorkflowAction === 'proposal'
      ? '审查已通过，等负责人确认后 executor 实施。'
      : '审查已通过。'
  if (!action && hasUserMention)
    return '这是一条普通呈报，不改变阶段；reviewer accept（没有独立 reviewer 时自己 accept）即为审查通过。'
  return ''
}

/** comment create 的统一输出：裁剪后的字段 + hint；TOON 与 --json 同一对象。 */
export function commentCreateView(
  result: Record<string, unknown>,
  content = '',
): Record<string, unknown> {
  const view = pickFields(result, COMMENT_CREATE_FIELDS)
  const hasUserMention = /mention:\/\/user\/\d+/.test(content)
  view.hint = `${commentScenarioHint(result, hasUserMention)}${COMMENT_CREATE_REMINDER}`
  return view
}

type CommentAgentChange =
  | { action: 'assign_role'; role: 'executor' | 'reviewer'; toAgentId: number }
  | { action: 'pause_agent' | 'resume_agent' | 'remove_agent'; agentId: number }

function parseAgentId(value: string, label: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw invalidParams(`${label} 必须是正整数 Agent ID`)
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
  return [...roles, ...membership]
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value]
}

/** 值不是 Markdown 链接/图片时的唯一提示；示例用单引号，因为 shell 里 value 需要整段加引号。 */
const ATTACH_VALUE_HINT =
  "--attach 的值必须是一个 Markdown 链接或图片，地址写本地文件，例如：'[标题](./tmp/file.md)'"

interface AttachmentValue {
  path: string
  label: string
  image: boolean
}

/**
 * `--attach` 的值：一个 Markdown 链接或图片，地址是本地文件。
 *
 * `![]()` 生成图片引用，`[]()` 生成链接引用（不改写用户写的形态）；
 * 恰好一个链接/图片，前后普通文字忽略；其它情况给一条统一提示。
 */
function parseAttachmentValue(value: string): AttachmentValue {
  const found: AttachmentValue[] = []
  walkTokens(lexer(value), (token) => {
    if (token.type !== 'link' && token.type !== 'image') return
    const path = typeof token.href === 'string' ? token.href.trim() : ''
    if (path.length === 0) return
    found.push({
      path,
      label: typeof token.text === 'string' ? token.text.trim() : '',
      image: token.type === 'image',
    })
  })
  const only = found.length === 1 ? found[0] : undefined
  if (!only) throw invalidParams(ATTACH_VALUE_HINT)
  return only
}

/** 正文末尾追加附件引用；每个附件一行，正文与引用块之间空一行。 */
function appendAttachmentReferences(content: string, references: string[]): string {
  if (references.length === 0) return content
  const body = content.trimEnd()
  return body.length === 0 ? references.join('\n') : `${body}\n\n${references.join('\n')}`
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
  } = services
  const comment = addPublicCommand(program, 'comment')

  // comment create
  comment
    .command('create')
    .description('创建评论；可在同一条评论里提交成员/职责指令')
    .option('--task-id <id>', 'Task ID（默认当前任务）', parseTaskId)
    .option(
      '--external-source-key <key>',
      '外部对象的键（URL / Message-ID / 告警指纹等）；同一个 key 重复调用返回原评论，不假设是 URL',
    )
    .option(
      '--content <content>',
      '评论正文（短内容）。普通评论、提案、验收必填；accept 没有审查意见时可省略',
    )
    .option('--content-file <path>', '从文件读取评论正文')
    .option(
      '--attach <value>',
      '上传本地文件并把引用追加到评论正文；正文已有同一附件的引用时不要再传。可重复；值是 [说明](<本地路径>) 或 ![说明](<本地路径>)，说明写读者看得懂的名称，路径含空格时用尖括号。',
      collect,
      [],
    )
    .option(
      '--reaction-to <eventId>',
      '回复某条任务事件：评论正文 ≤8 字节为轻回复，更长是回复评论；accept/reject 配合 --workflow-action 回复被审呈报。不能回复轻回复。要 @ 用户必须用它锚定一条用户评论、用户创建的任务描述、流程动作或自动跟进：执行者不需要锚点，审查者和其他 Agent 还要求那条消息 @ 过自己。提案/验收是例外：proposal/acceptance 直接 @ 用户，不用 --reaction-to；只有执行者能发',
    )
    .option(
      '--workflow-action <action>',
      '提交流程动作：proposal/acceptance（executor 呈报，必带 Markdown 文档附件且 @ 用户）；accept（reviewer 审查通过：配 --reaction-to 回复呈报；正文可写审查范围、保留意见和后续要求，没有审查意见请省略 --content）；reject（reviewer 配 --reaction-to + 原因，回复呈报；负责人/父任务任务级）；confirm/rediscuss（任务级）',
    )
    .option('--executor <agentId>', '设执行者（不是成员时加入，暂停的恢复）')
    .option('--reviewer <agentId>', '设审查者（不是成员时加入，暂停的恢复）')
    .option('--pause <agentIds>', '停用成员（逗号分隔）')
    .option('--resume <agentIds>', '恢复成员（逗号分隔）')
    .option('--remove <agentIds>', '移除成员（逗号分隔）')
    .addHelpText(
      'after',
      [
        '',
        '说明：',
        '  - 成员/职责指令与评论在同一事务生效；纯成员操作可省略正文。',
        '  - 成员/职责指令（--executor/--reviewer/--pause/--resume/--remove）有任务访问权限即可用；--executor / --reviewer 目标不是成员时加入（暂停的恢复）。',
        '  - 提案/验收必须 @ 用户；reviewer accept（没有独立 reviewer 时自己 accept）即为审查通过。',
      ].join('\n'),
    )
    .action(
      withErrorHandling(
        async (opts: {
          taskId?: number
          content?: string
          contentFile?: string
          attach?: string[]
          workflowAction?: string
          executor?: string
          reviewer?: string
          pause?: string
          resume?: string
          remove?: string
          reactionTo?: string
          externalSourceKey?: string
        }) => {
          const taskId = opts.taskId ?? requireTaskId()
          if (opts.content !== undefined && opts.contentFile !== undefined) {
            throw invalidParams('不能同时指定 --content 和 --content-file')
          }
          const agentChanges = buildCommentAgentChanges(opts)
          const content =
            opts.contentFile === undefined
              ? (opts.content ?? '')
              : readFileSync(opts.contentFile, 'utf8')
          const attachmentArgs = opts.attach ?? []
          // 值解析（格式/空值）在回复屏障之前：格式错误先报，不落草稿。
          const attachments = attachmentArgs.map(parseAttachmentValue)
          const programMode = services.runtime.programMode()
          const params: Record<string, unknown> = {
            taskId,
            content,
            ...(programMode
              ? {}
              : {
                  authorId: requireAgentId(),
                  authorType: 'agent' as const,
                  authorTaskId: requireTaskId(),
                }),
            ...(opts.externalSourceKey === undefined
              ? {}
              : { externalSourceKey: opts.externalSourceKey }),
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
              throw invalidParams('--reaction-to 必须是正整数事件 ID')
            params.reactionToEventId = reactionToEventId
          }

          // 回复读取屏障：只拦「纯评论回复」——非 reaction、无 workflow action / 成员变更副作用、
          // 有正文或附件、目标为本任务。带副作用的发布不是「重复回复」，若被草稿机制拦下会静默丢掉阶段
          // 推进/成员变更，因此照常发布。命中时 daemon 已把他人未读事件投递给本次 CLI 结果
          //（steer 只提示、queue 带正文），CLI 落草稿不发布。
          const isReaction = opts.reactionTo !== undefined
          const hasPublishSideEffect = opts.workflowAction !== undefined || agentChanges.length > 0
          if (
            !programMode &&
            !isReaction &&
            !hasPublishSideEffect &&
            (content.trim().length > 0 || attachments.length > 0) &&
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
              const throughEventId =
                typeof unread.throughEventId === 'number' ? unread.throughEventId : 0
              const draftPath = heldReplyDraftPath(services.runtime.cwd, taskId)
              mkdirSync(dirname(draftPath), { recursive: true })
              writeFileSync(draftPath, content, 'utf8')
              const judge = `判断这条评论是否仍然成立、是否包含别人没说过的增量：
1. 不成立：改完再发布，或删掉草稿；
2. 仍然成立且有增量：改掉重复部分，只发增量信息（用 --content-file 发送）；
3. 仍然成立但没有增量：用 --reaction-to 轻回复。`

              let detail: string
              let instruction: string
              if (text.length > 0) {
                detail = `你的评论未发布：有 ${count} 条你还没读的更新（最新 #${throughEventId}），正文见下。`
                instruction = `内容已存为草稿 ${draftPath}。读完下面的更新后，${judge}`
              } else {
                detail = `你的评论未发布：有 ${count} 条更新（最新 #${throughEventId}），可能已经在你的上下文里。`
                instruction = `内容已存为草稿 ${draftPath}。看到这些更新后，${judge}`
              }
              // 只换输出形式：hint = 原来的 `${detail}${instruction}`，正文单独给。
              const pending =
                attachmentArgs.length > 0
                  ? `\n待上传附件：${attachmentArgs.join('、')}（重发时带上同样的 --attach）\n`
                  : ''
              output({
                status: 'held',
                hint: `${detail}${pending}${instruction}`,
                ...(text ? { text } : {}),
                ...(attachmentArgs.length > 0 ? { attachmentArgs } : {}),
              })
              return
            }
          }

          if (attachments.length > 0) {
            // 先校验全部目标，全部通过再上传：第 N 个无效时不会留下已上传的附件行。
            for (const { path: filePath } of attachments) await assertUploadableAttachment(filePath)
            const references: string[] = []
            for (const { path: filePath, label, image } of attachments) {
              const uploaded = await uploadAttachment(filePath, services, taskId)
              const attachmentRef =
                typeof uploaded.attachmentRef === 'string' ? uploaded.attachmentRef : ''
              if (attachmentRef.length === 0)
                throw cliError('InvalidEndpointResponse', `附件上传响应缺少引用：${filePath}`)
              const uploadedName =
                typeof uploaded.filename === 'string' && uploaded.filename.length > 0
                  ? uploaded.filename
                  : basename(filePath)
              const filename = label.length > 0 ? label : uploadedName
              references.push(
                buildMarkdownReference(
                  attachmentRef,
                  filename,
                  undefined,
                  image ? 'image' : 'link',
                ),
              )
            }
            params.content = appendAttachmentReferences(content, references)
          }

          const result = await serverApiCall('comment/create', params)
          output(commentCreateView(result as Record<string, unknown>, content))
          if (opts.contentFile) {
            const draftPath = heldReplyDraftPath(services.runtime.cwd, taskId)
            if (resolve(opts.contentFile) === resolve(draftPath)) {
              try {
                rmSync(draftPath, { force: true })
              } catch {
                // 草稿是临时件；清理失败不影响已发布结果。
              }
            }
          }
        },
      ),
    )
}
