/**
 * session 子命令组 — Session 管理
 *
 * beecodeai session list           [--task-id <id>] [--agent-id <id>] [--status <status>]
 * beecodeai session get             --id <id>
 * beecodeai session context-usage   --id <id>
 * beecodeai session interrupt       --id <id>
 * beecodeai session close           --id <id>
 * beecodeai session reset
 *
 * 定位为 Agent 专用工具：
 * - 代管子任务：list 看同 task 下所有 session 状态，interrupt/close 干预
 * - 排查问题：get 拿 Server canonical 会话行（desiredState/lastStatus 等），
 *   context-usage 看当前上下文用量
 * - 自助重置：reset 无参数、只作用于当前会话，本轮结束后替换会话
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Command } from 'commander'
import { taskSessionsDir, taskWorkdir } from '../../services/task-paths'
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
  const { daemonApiCall, getAuthorTaskId, output, runtime, serverApiCall, withErrorHandling } =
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
        const detail = result as Record<string, unknown>
        output({ ...detail, ...localSessionPaths(detail, opts.id) }, (data) =>
          pickFields(data as Record<string, unknown>, [
            ...SESSION_DETAIL_FIELDS,
            'workdir',
            'storePath',
          ]),
        )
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

  // session reset
  session
    .command('reset')
    .description('重置当前会话：本轮结束后结束当前会话，用任务事件重建后继续')
    .addHelpText('after', '\n建议先发一条简短交接评论，再执行；交接会进新会话的首屏。')
    .action(
      withErrorHandling(async () => {
        const result = await daemonApiCall('daemon/session/requestReset', {
          sessionId: runtime.requireSessionId(),
        })
        output(result)
      }),
    )
}

/**
 * 会话在本机的 workdir / storePath。
 *
 * Server 不存这两项：它们由各台机器的数据目录决定。这里只用本机约定推导，
 * 并且**只在真实存在时返回**——跨机器的会话自然拿不到，不猜路径。
 */
function localSessionPaths(
  detail: Record<string, unknown>,
  sessionId: number,
): { workdir?: string; storePath?: string } {
  const { taskId, agentId } = detail
  if (typeof taskId !== 'number' || typeof agentId !== 'number') return {}
  const workdir = taskWorkdir(taskId, agentId)
  const storePath = join(taskSessionsDir(taskId), `${sessionId}.sqlite`)
  return {
    ...(existsSync(workdir) ? { workdir } : {}),
    ...(existsSync(storePath) ? { storePath } : {}),
  }
}
