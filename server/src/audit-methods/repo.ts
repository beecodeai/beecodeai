import type { AuditDomain, AuditMethod, ExcludedMethod } from '../audit.js'

const audited: readonly AuditMethod[] = [
  { method: 'repo/create', targetType: 'repo', failureAudited: true },
  { method: 'repo/update', targetType: 'repo', failureAudited: true },
  { method: 'repo/delete', targetType: 'repo', failureAudited: true },
  { method: 'task/setOwner', targetType: 'task', failureAudited: true },
  {
    method: 'repo/removeCredentialShare',
    targetType: 'repo',
    targetIdParam: 'repoId',
    failureAudited: true,
  },
  {
    method: 'repo/setCredentialAutoMaterialize',
    targetType: 'repo',
    targetIdParam: 'repoId',
    failureAudited: true,
  },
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

const excluded: readonly ExcludedMethod[] = [
  { method: 'repo/get', reason: '纯读：不改变状态' },
  { method: 'repo/list', reason: '纯读：不改变状态' },
  { method: 'repo/setPinned', reason: '个人偏好：不记' },
]

export const repo: AuditDomain = { audited, excluded }
