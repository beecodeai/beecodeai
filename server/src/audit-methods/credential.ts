import type { AuditDomain, AuditFailureInfo, AuditMethod, ExcludedMethod } from '../audit.js'
import { sessionAuthority } from '../daemon-authority.js'
import type { HandlerCtx } from '../rpc.js'

/**
 * 两个 materialize 的失败 actor：按 sessionId 取 sessionAuthority 构造 agent；绝不抛错。
 * 解析不到或会话不属本 Computer 时返回 null，由失败钩子按 r35 D26 降级 anonymous。
 */
async function materializeFailureActor(
  ctx: HandlerCtx,
  params: Record<string, unknown>,
): Promise<AuditFailureInfo | null> {
  if (!ctx.computerPrincipal) return null
  const sessionId = params.sessionId
  if (typeof sessionId !== 'number') return null
  try {
    const authority = await sessionAuthority(ctx.deps.db.orm, sessionId)
    if (Number(authority.computer.id) !== ctx.computerPrincipal.computerId) return null
    return {
      actor: {
        type: 'agent',
        agentId: Number(authority.agent.id),
        ownerUserId: Number(authority.computer.ownerUserId),
        taskId: Number(authority.task.id),
        name: String(authority.agent.name),
      },
    }
  } catch (error) {
    console.error('[audit] materialize failure actor lookup failed', error)
    return null
  }
}

const audited: readonly AuditMethod[] = [
  { method: 'credential/create', targetType: 'credential', failureAudited: true },
  { method: 'credential/createTemporary', targetType: 'credential', failureAudited: true },
  {
    method: 'credential/createTemporaryFromModelProvider',
    targetType: 'credential',
    failureAudited: true,
  },
  { method: 'credential/update', targetType: 'credential', failureAudited: true },
  {
    method: 'task/authorizeCredential',
    targetType: 'credential',
    targetIdParam: 'credentialId',
    failureAudited: true,
  },
  {
    method: 'task/revokeCredential',
    targetType: 'credential',
    targetIdParam: 'credentialId',
    failureAudited: true,
  },
  { method: 'credential/delete', targetType: 'credential', failureAudited: true },
  { method: 'programToken/create', targetType: 'programToken', failureAudited: true },
  { method: 'programToken/reveal', targetType: 'programToken', failureAudited: true },
  { method: 'programToken/revoke', targetType: 'programToken', failureAudited: true },
  { method: 'credential/reveal', targetType: 'credential', failureAudited: true },
  {
    method: 'daemon/credential/materialize',
    targetType: 'credential',
    failureAudited: true,
    targetIdParam: 'credentialId',
    failureExtract: materializeFailureActor,
  },
  { method: 'modelProvider/create', targetType: 'modelProvider', failureAudited: true },
  { method: 'modelProvider/update', targetType: 'modelProvider', failureAudited: true },
  { method: 'modelProvider/delete', targetType: 'modelProvider', failureAudited: true },
  { method: 'modelProvider/reveal', targetType: 'modelProvider', failureAudited: true },
  {
    method: 'daemon/provider/materialize',
    targetType: 'modelProvider',
    failureAudited: true,
    targetIdParam: 'providerId',
    failureExtract: materializeFailureActor,
  },
]

const excluded: readonly ExcludedMethod[] = [
  { method: 'credential/get', reason: '纯读元数据；明文读取走对应的 reveal 方法' },
  { method: 'credential/list', reason: '纯读：不改变状态' },
  { method: 'credential/usage', reason: '纯读：审计使用记录' },
  { method: 'programToken/list', reason: '纯读：不改变状态' },
  { method: 'modelProvider/get', reason: '纯读元数据；明文读取走对应的 reveal 方法' },
  { method: 'modelProvider/list', reason: '纯读：不改变状态' },
  {
    method: 'modelProvider/selfTest',
    reason: '诊断/计算：更新最后一次模型检测状态（best-effort）',
  },
]

export const credential: AuditDomain = { audited, excluded }
