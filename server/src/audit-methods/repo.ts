import type { AuditDomain, ExcludedMethod } from '../audit.js'

const excluded: readonly ExcludedMethod[] = [
  { method: 'repo/addAgent', reason: '计划纳入 S4（代码库治理），本片未接入' },
  { method: 'repo/addMember', reason: '计划纳入 S4（代码库治理），本片未接入' },
  { method: 'repo/create', reason: '计划纳入 S4（代码库治理），本片未接入' },
  { method: 'repo/delete', reason: '计划纳入 S4（代码库治理），本片未接入' },
  { method: 'repo/get', reason: '纯读：不改变状态' },
  { method: 'repo/list', reason: '纯读：不改变状态' },
  { method: 'repo/removeAgent', reason: '计划纳入 S4（代码库治理），本片未接入' },
  { method: 'repo/removeCredentialShare', reason: '计划纳入 S4（代码库治理），本片未接入' },
  { method: 'repo/removeMember', reason: '计划纳入 S4（代码库治理），本片未接入' },
  { method: 'repo/setCredentialAutoMaterialize', reason: '计划纳入 S4（代码库治理），本片未接入' },
  { method: 'repo/setPinned', reason: '个人偏好：不记' },
  { method: 'repo/update', reason: '计划纳入 S4（代码库治理），本片未接入' },
]

export const repo: AuditDomain = { audited: [], excluded }
