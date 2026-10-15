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
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import {
  type CliCommandServices,
  invalidParams,
  parsePositiveId,
  parseTaskId,
} from '../runtime-services'

// ============================================================================
// 列/字段定义
// ============================================================================

// 字段与 Server sessions 表 canonical 行一致（session/list、session/get 原样返回表行）
const SESSION_LIST_FIELDS = [
  'id',
  'agentId',
  'desiredState',
  'lastStatus',
  'desiredEndedAt',
  'desiredReason',
] as const

const SESSION_DETAIL_FIELDS = [
  'id',
  'taskId',
  'agentId',
  'computerId',
  'desiredState',
  'desiredReason',
  'desiredEndedAt',
  'lastStatus',
  'lastStatusAt',
  'createdAt',
] as const

// ============================================================================
// 命令注册
// ============================================================================

export function registerSessionCommands(program: Command, services: CliCommandServices): void {
  const { getAuthorTaskId, output, serverApiCall, withErrorHandling } = services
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
        if (!taskId) throw invalidParams('session list 必须提供 --task-id 或 session context')
        const params: Record<string, unknown> = { taskId: taskId }
        if (opts.agentId) params.agentId = opts.agentId
        if (opts.status) params.lastStatus = opts.status.replaceAll('-', '_')
        const result = await serverApiCall('session/list', params)
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          return { items: pickList(items, SESSION_LIST_FIELDS) }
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
        output(result, (data) => pickFields(data as Record<string, unknown>, SESSION_DETAIL_FIELDS))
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
        const result = await serverApiCall('session/messages', params)
        output(result)
      }),
    )

  // session interrupt
  session
    .command('interrupt')
    .description('中断 Session 当前 turn')
    .requiredOption('--id <id>', 'Session ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('session/interrupt', { sessionId: opts.id })
        output(result)
      }),
    )

  for (const operation of [
    ['git-status', '查看 Session workdir Git 状态', 'session/gitStatus'],
    ['context-usage', '查看 Session Runtime 上下文用量', 'session/contextUsage'],
  ] as const) {
    session
      .command(operation[0])
      .description(operation[1])
      .requiredOption('--id <id>', 'Session ID', parsePositiveId)
      .action(
        withErrorHandling(async (opts: { id: number }) => {
          const result = await serverApiCall(operation[2], { sessionId: opts.id })
          output(result)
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
        output(result)
      }),
    )

  // session abandon
  session
    .command('abandon')
    .description('重置 Session（永久关闭，不可 reopen）')
    .requiredOption('--id <id>', 'Session ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('session/abandon', { sessionId: opts.id })
        output(result)
      }),
    )
}

/** 将 Commander 字符串选项转为 number（未提供时返回 undefined） */
function parseNumericOption(v: string): number | undefined {
  const n = parseInt(v, 10)
  return Number.isNaN(n) ? undefined : n
}
