import type { AuditDomain, ExcludedMethod } from '../audit.js'

const excluded: readonly ExcludedMethod[] = [
  { method: 'credential/copy', reason: '已下线桩（credential/copy）：无状态变更' },
  { method: 'credential/create', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'credential/delete', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'credential/get', reason: '纯读元数据；明文读取走对应的 reveal 方法' },
  { method: 'credential/list', reason: '纯读：不改变状态' },
  { method: 'credential/reveal', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'credential/save', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'credential/update', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'daemon/credential/materialize', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'daemon/provider/materialize', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'modelProvider/create', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'modelProvider/delete', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'modelProvider/get', reason: '纯读元数据；明文读取走对应的 reveal 方法' },
  { method: 'modelProvider/list', reason: '纯读：不改变状态' },
  { method: 'modelProvider/reveal', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'modelProvider/update', reason: '计划纳入 S5（凭证与模型），本片未接入' },
  { method: 'modelProvider/selfTest', reason: '诊断/计算：无状态变更' },
]

export const credential: AuditDomain = { audited: [], excluded }
