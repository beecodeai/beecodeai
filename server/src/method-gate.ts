import type { MethodPolicy } from './method-policy.js'
import { isPrivilegedExecutorByTask } from './privileged-executor.js'
import { type HandlerCtx, RpcError } from './rpc.js'

/**
 * 方法级特权门的唯一执行点（Router 调用，handler 不 import）。
 *
 * audience 已在认证层完成：public / enrollment / human / superadmin / computer 各自
 * 只接受对应凭证。这里只补「human-or-agent 里再区分特权」这一档。
 */
export async function assertMethodGate(ctx: HandlerCtx, gate: MethodPolicy['gate']): Promise<void> {
  if (gate !== 'human-or-privileged') return
  if (!ctx.agentPrincipal) return
  const privileged = await isPrivilegedExecutorByTask(
    ctx.deps.db.orm,
    ctx.agentPrincipal.agentId,
    ctx.agentPrincipal.taskId,
  )
  if (privileged) return
  throw new RpcError('PermissionDenied', '该操作需要用户成员或特权执行者')
}
