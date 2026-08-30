/**
 * session 子命令组 — Session 管理
 *
 * beecodeai session list      [--task-id <id>] [--agent-id <id>] [--status <status>]
 * beecodeai session get        --id <id>
 * beecodeai session messages   --id <id> [--before-seq <n>] [--limit <n>]
 * beecodeai session interrupt  --id <id>
 * beecodeai session close      --id <id>
 * beecodeai session abandon    --id <id>
 *
 * 定位为 Agent 专用工具：
 * - 监工场景：list 看同 task 下所有 session 状态，interrupt/close/abandon 干预
 * - 排查问题：get 拿 Server canonical 会话行（desiredState/lastStatus 等），
 *   raw message 用 messages 命令读取
 * - 快速查看：messages 读 normalized 消息了解会话情况
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parsePositiveId, parseTaskId } from '../runtime-services'

// ============================================================================
// 列/字段定义
// ============================================================================

// 字段与 Server sessions 表 canonical 行一致（session/list、session/get 原样返回表行）
const SESSION_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'AGENT', key: 'agentId' },
  { header: 'DESIRED', key: 'desiredState' },
  { header: 'STATUS', key: 'lastStatus' },
  {
    header: 'ENDED',
    key: 'desiredEndedAt',
    format: (v: unknown) => (v ? formatTimestamp(v) : '-'),
  },
  { header: 'REASON', key: 'desiredReason' },
]

const SESSION_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['taskId', '任务'],
  ['agentId', 'Agent'],
  ['computerId', 'Computer'],
  ['desiredState', '期望状态'],
  ['desiredReason', '结束原因'],
  ['desiredEndedAt', '结束时间'],
  ['lastStatus', '最近状态'],
  ['lastStatusAt', '最近状态时间'],
  ['createdAt', '创建时间'],
]

// ============================================================================
// 命令注册
// ============================================================================

export function registerSessionCommands(program: Command, services: CliCommandServices): void {
  const { daemonApiCall, getAuthorTaskId, output, serverApiCall, withErrorHandling, write } =
    services
  const session = addPublicCommand(program, 'session')

  // session list
  session
    .command('list')
    .description('列出 Session')
    .option('--task-id <id>', '按任务 ID 筛选（session 内默认使用当前 task）', parseTaskId)
    .option('--agent-id <id>', '按 Agent ID 筛选', parsePositiveId)
    .option(
      '--status <status>',
      '按最近状态 lastStatus 筛选: not-running|preparing|idle|turn-running|turn-error|ended|failed',
    )
    .action(
      withErrorHandling(async (opts: { taskId?: number; agentId?: number; status?: string }) => {
        const taskId = opts.taskId ?? getAuthorTaskId()
        if (!taskId) throw new Error('session list 必须提供 --task-id 或 session context')
        const params: Record<string, unknown> = { taskId: taskId }
        if (opts.agentId) params.agentId = opts.agentId
        if (opts.status) params.lastStatus = opts.status.replaceAll('-', '_')
        const result = await serverApiCall('session/list', params)
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          formatTable(items, SESSION_LIST_COLUMNS, write)
        })
      }),
    )

  // session get
  session
    .command('get')
    .description('获取 Session 详情（含 workdir 和 storePath）')
    .requiredOption('--id <id>', 'Session ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('session/get', { sessionId: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, SESSION_DETAIL_FIELDS, write)
        })
      }),
    )

  // session messages
  session
    .command('messages')
    .description('查看 Session 消息（normalized，界面展示用）')
    .requiredOption('--id <id>', 'Session ID', parsePositiveId)
    .option('--before-seq <n>', '翻页锚点：只返回 seq 小于此值的消息', parseNumericOption)
    .option('--limit <n>', '每页条数（默认 50）', parseNumericOption)
    .action(
      withErrorHandling(async (opts: { id: number; beforeSeq?: number; limit?: number }) => {
        const params: Record<string, unknown> = { sessionId: opts.id }
        if (opts.beforeSeq !== undefined) params.beforeSeq = opts.beforeSeq
        if (opts.limit !== undefined) params.limit = opts.limit
        const result = await daemonApiCall('daemon/session/messages', params)
        output(result, (data) => {
          const envelope = data as {
            events: unknown[]
            nextCursor: number
            hasMore?: boolean
          }
          if (envelope.events.length === 0) {
            write('(无消息)')
            return
          }
          write(`nextCursor: ${envelope.nextCursor}  hasMore: ${envelope.hasMore ?? false}`)
          write('---')
          for (const msg of envelope.events) {
            write(JSON.stringify(msg, null, 2))
            write('---')
          }
        })
      }),
    )

  // session interrupt
  session
    .command('interrupt')
    .description('中断 Session 当前 turn')
    .requiredOption('--id <id>', 'Session ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await daemonApiCall('daemon/session/interrupt', { sessionId: opts.id })
        output(result, (data) => {
          write(String(data))
        })
      }),
    )

  for (const operation of [
    ['git-status', '查看 Session workdir Git 状态', 'daemon/session/gitStatus'],
    ['context-usage', '查看 Session Runtime 上下文用量', 'daemon/session/contextUsage'],
  ] as const) {
    session
      .command(operation[0])
      .description(operation[1])
      .requiredOption('--id <id>', 'Session ID', parsePositiveId)
      .action(
        withErrorHandling(async (opts: { id: number }) => {
          const result = await daemonApiCall(operation[2], { sessionId: opts.id })
          output(result, (data) => write(JSON.stringify(data, null, 2)))
        }),
      )
  }

  // session close
  session
    .command('close')
    .description('关闭 Session')
    .requiredOption('--id <id>', 'Session ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('session/close', { sessionId: opts.id })
        output(result, (data) => {
          writeAcceptance(data, write)
        })
      }),
    )

  // session abandon
  session
    .command('abandon')
    .description('废弃 Session（永久关闭，不可 reopen）')
    .requiredOption('--id <id>', 'Session ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('session/abandon', { sessionId: opts.id })
        output(result, (data) => {
          writeAcceptance(data, write)
        })
      }),
    )
}

/** session/close、session/abandon 只返回受理结果，不返回会话行 */
function writeAcceptance(data: unknown, write: (value: string) => void): void {
  const { accepted, sessionId } = data as { accepted: boolean; sessionId: number }
  write(`已受理: ${accepted ? '是' : '否'}  sessionId: ${sessionId}`)
}

/** 将 Commander 字符串选项转为 number（未提供时返回 undefined） */
function parseNumericOption(v: string): number | undefined {
  const n = parseInt(v, 10)
  return Number.isNaN(n) ? undefined : n
}
