import type { AuditDomain, AuditMethod, ExcludedMethod, ManualAuditAction } from '../audit.js'

const audited: readonly AuditMethod[] = [
  { method: 'repo/create', targetType: 'repo', failureAudited: true },
  { method: 'repo/update', targetType: 'repo', failureAudited: true },
  { method: 'repo/delete', targetType: 'repo', failureAudited: true },
  { method: 'repo/provision', targetType: 'repo', failureAudited: true },
  {
    method: 'repo/pushMirrorAdd',
    targetType: 'repo',
    targetIdParam: 'repoId',
    failureAudited: true,
  },
  {
    method: 'repo/pushMirrorDelete',
    targetType: 'repo',
    targetIdParam: 'repoId',
    failureAudited: true,
  },
  { method: 'repo/setArchived', targetType: 'repo', failureAudited: true },
  { method: 'task/setOwner', targetType: 'task', failureAudited: true },
  { method: 'team/create', targetType: 'team', failureAudited: true },
  { method: 'team/update', targetType: 'team', failureAudited: true },
  { method: 'team/delete', targetType: 'team', failureAudited: true },
  { method: 'team/addMember', targetType: 'team', targetIdParam: 'teamId', failureAudited: true },
  {
    method: 'team/removeMember',
    targetType: 'team',
    targetIdParam: 'teamId',
    failureAudited: true,
  },
  { method: 'team/addAgent', targetType: 'team', targetIdParam: 'teamId', failureAudited: true },
  { method: 'team/removeAgent', targetType: 'team', targetIdParam: 'teamId', failureAudited: true },
]

const manual: readonly ManualAuditAction[] = [
  {
    action: 'task/setTeam',
    targetType: 'task',
    reason: '团队变更：治理动作，由 task/update 在事务内写成功审计',
  },
]

const excluded: readonly ExcludedMethod[] = [
  { method: 'repo/get', reason: '纯读：不改变状态' },
  { method: 'repo/list', reason: '纯读：不改变状态' },
  { method: 'repo/setPinned', reason: '个人偏好：不记' },
  { method: 'repo/pushMirrorGet', reason: '纯读：实时读取 Gitea 镜像列表，不改变状态' },
  {
    method: 'repo/pushMirrorSync',
    reason: '只触发 Gitea 整仓同步，不改变镜像配置；结果由 Gitea last_error/last_update 反映',
  },
  { method: 'team/giteaAccess', reason: '纯读：实时读取 Gitea 访问状态，不改变状态' },
  {
    method: 'team/syncGiteaAccess',
    reason: '幂等投影：访问权由 DB 与已审计的成员 / 负责人变更决定，同步本身不产生新的授权决策',
  },
]

export const repo: AuditDomain = { audited, excluded, manual }
