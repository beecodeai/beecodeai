import type { AuditDomain, ExcludedMethod } from '../audit.js'

const excluded: readonly ExcludedMethod[] = [
  { method: 'agent/create', reason: '计划纳入 S3（设备与智能体），本片未接入' },
  { method: 'agent/delete', reason: '计划纳入 S3（设备与智能体），本片未接入' },
  { method: 'agent/get', reason: '纯读：不改变状态' },
  { method: 'agent/list', reason: '纯读：不改变状态' },
  { method: 'agent/modelOptions', reason: '诊断/计算：无状态变更' },
  { method: 'agent/selfTest', reason: '诊断/计算：无状态变更' },
  { method: 'agent/update', reason: '计划纳入 S3（设备与智能体），本片未接入' },
  { method: 'computer/create', reason: '计划纳入 S3（设备与智能体），本片未接入' },
  { method: 'computer/delete', reason: '计划纳入 S3（设备与智能体），本片未接入' },
  { method: 'computer/get', reason: '纯读：不改变状态' },
  { method: 'computer/installConfig', reason: '计划纳入 S3（设备与智能体），本片未接入' },
  { method: 'computer/list', reason: '纯读：不改变状态' },
  { method: 'computer/rename', reason: '归属个人且不敏感：不记' },
  { method: 'computer/resource', reason: '纯读：不改变状态' },
  { method: 'computer/runtimeInfo', reason: '纯读：不改变状态' },
  { method: 'computer/runtimeInstall', reason: '计划纳入 S3（设备与智能体），本片未接入' },
  { method: 'computer/skillList', reason: '纯读：不改变状态' },
  { method: 'computer/skillRead', reason: '纯读：不改变状态' },
  { method: 'computer/status', reason: '纯读：不改变状态' },
  { method: 'computer/upgradeDaemon', reason: '计划纳入 S3（设备与智能体），本片未接入' },
  { method: 'daemon/computer/enroll', reason: '计划纳入 S3（设备与智能体），本片未接入' },
]

export const device: AuditDomain = { audited: [], excluded }
