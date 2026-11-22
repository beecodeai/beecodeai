import type { AuditDomain, AuditMethod, ExcludedMethod } from '../audit.js'

const audited: readonly AuditMethod[] = [
  { method: 'computer/create', targetType: 'computer', failureAudited: true },
  { method: 'computer/delete', targetType: 'computer', failureAudited: true },
  { method: 'computer/installConfig', targetType: 'computer', failureAudited: true },
  // 未认领时用登录码换安装配置：只记成功（错码不改变状态，限流已兜住）。
  {
    method: 'bootstrap/daemonInstallConfig',
    targetType: 'computer',
    failureAudited: false,
  },
  { method: 'computer/upgradeDaemon', targetType: 'computer', failureAudited: true },
  { method: 'computer/runtimeInstall', targetType: 'computer', failureAudited: true },
  { method: 'computer/dependencyInstall', targetType: 'computer', failureAudited: true },
  { method: 'computer/giteaConfigure', targetType: 'computer', failureAudited: true },
  { method: 'computer/giteaClear', targetType: 'computer', failureAudited: true },
  {
    method: 'daemon/computer/enroll',
    targetType: 'computer',
    failureAudited: true,
    targetIdParam: 'computerId',
  },
  { method: 'agent/create', targetType: 'agent', failureAudited: true },
  { method: 'agent/update', targetType: 'agent', failureAudited: true },
  { method: 'agent/delete', targetType: 'agent', failureAudited: true },
]

const excluded: readonly ExcludedMethod[] = [
  { method: 'agent/get', reason: '纯读：不改变状态' },
  { method: 'agent/list', reason: '纯读：不改变状态' },
  { method: 'agent/modelOptions', reason: '诊断/计算：无状态变更' },
  { method: 'agent/selfTest', reason: '诊断/计算：无状态变更' },
  { method: 'computer/get', reason: '纯读：不改变状态' },
  { method: 'computer/list', reason: '纯读：不改变状态' },
  { method: 'computer/rename', reason: '归属个人且不敏感：不记' },
  { method: 'computer/resource', reason: '纯读：不改变状态' },
  { method: 'computer/runtimeInfo', reason: '纯读：更新最后一次引擎观测快照（best-effort）' },
  { method: 'computer/runtimeCredential', reason: '纯读；响应含凭据，不记录 body' },
  {
    method: 'computer/runtimeProbe',
    reason: '诊断/计算：更新最后一次模型检测状态（best-effort）；响应不含凭据',
  },
  { method: 'computer/skillList', reason: '纯读：不改变状态' },
  { method: 'computer/skillRead', reason: '纯读：不改变状态' },
  { method: 'computer/status', reason: '纯读：不改变状态' },
  { method: 'computer/giteaStatus', reason: '纯读：不改变状态' },
  { method: 'computer/gitKeyStatus', reason: '纯读：不改变状态' },
  // 只在本机生成一把 SSH 密钥，可逆且不改变任何平台状态；与 computer/rename 同类，不记审计。
  { method: 'computer/gitKeyGenerate', reason: '本机可逆动作：不改变平台状态' },
  // 安装助手：只校验已签发的配置码并按请求地址重编码，不签发新码、不改变状态；装机由 enroll 记账。
  { method: 'daemon/computer/prepareInstallConfig', reason: '纯读：重编码配置码，不改变状态' },
  { method: 'daemon/computer/info', reason: '纯读：读当前电脑名称与在线状态，不改变状态' },
]

export const device: AuditDomain = { audited, excluded }
