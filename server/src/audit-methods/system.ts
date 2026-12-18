import type { AuditDomain, AuditMethod, ExcludedMethod } from '../audit.js'

const audited: readonly AuditMethod[] = [
  {
    // 等保审计管理：审计管理员查询本身留痕；非超管 403 不记（r35 §5.2）
    method: 'audit/list',
    targetType: 'audit',
    failureAudited: false,
    writeCondition: (params) => params.cursor === undefined,
  },
  // 全局配置：只记 set/clear，绝不记值（A 类，同事务）。
  // 唯一例外：运行统计开关（BEECODEAI_SERVER_USAGE_STATS）是产品治理决定、不是密钥，
  // 它的 after 额外记规范化后的值；其它键（含全部密钥）仍只记 set/clear。
  { method: 'serverConfig/update', targetType: 'serverConfig', failureAudited: true },
  // 全局配置读取（含密钥明文）：只记读取分组，绝不记值。
  // 超管授权在认证层（human-request-auth 的 superadmin 档），越权 403 到不了
  // dispatch 的失败钩子，故不记失败。
  { method: 'serverConfig/list', targetType: 'serverConfig', failureAudited: false },
  // 全局重索引：记 indexName/status，绝不记密钥（B 类独立写）
  { method: 'search/rebuild', targetType: 'searchRebuild', failureAudited: true },
]

const excluded: readonly ExcludedMethod[] = [
  // 只读元数据：读取审计筛选目录，不改变状态，不落审计。
  { method: 'audit/methods', reason: '纯读：读取审计筛选目录，不改变状态' },
  { method: 'antigravity/authCancel', reason: '运行时授权交互：不改变中心治理状态' },
  { method: 'antigravity/authLogout', reason: '运行时授权交互：不改变中心治理状态' },
  { method: 'antigravity/authStart', reason: '运行时授权交互：不改变中心治理状态' },
  { method: 'antigravity/authSubmitCode', reason: '运行时授权交互：不改变中心治理状态' },
  { method: 'codebuddy/authCancel', reason: '运行时授权交互：不改变中心治理状态' },
  { method: 'codebuddy/authLogout', reason: '运行时授权交互：不改变中心治理状态' },
  { method: 'codebuddy/authStart', reason: '运行时授权交互：不改变中心治理状态' },
  { method: 'codebuddy/authStatus', reason: '纯读：不改变状态' },
  { method: 'attachment/get', reason: '纯读：不改变状态' },
  { method: 'comment/create', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'team/list', reason: '纯读：不改变状态' },
  { method: 'team/get', reason: '纯读：不改变状态' },
  { method: 'file/createAccessUrl', reason: '内容型/非治理：不记' },
  { method: 'file/getMetadata', reason: '内容型/非治理：不记' },
  { method: 'gitea/testConnection', reason: '纯读：只读已保存配置并探测 Gitea，不改变状态' },
  { method: 'gitea/orgStatus', reason: '纯读：只探测 Gitea 组织状态，不改变状态' },
  { method: 'gitea/syncStatus', reason: '纯读：只读同步状态，不改变状态' },
  {
    method: 'gitea/syncAll',
    reason: '幂等重放：把产品现有状态重新登记，不产生新的授权决策',
  },
  {
    method: 'gitea/ensureOrg',
    reason:
      '部署级一次性幂等引导（创建空的 private 组织），不改变任何访问权、不产生业务内容；重复执行不改变状态，建仓/团队/成员等真正改权限的动作在后续子任务各自审计',
  },
  {
    method: 'gitea/syncSelf',
    reason:
      '登录时自助幂等同步：只把当前用户加入其已映射团队，不产生授权决策；每次登录都触发，记审计只会刷屏',
  },
  { method: 'daemon/computer/heartbeat', reason: '系统自动/设备内部：非人工治理' },
  { method: 'daemon/executionContext/get', reason: '系统自动/设备内部：非人工治理' },
  { method: 'daemon/desktop/sync', reason: '系统自动/设备内部：非人工治理' },
  { method: 'daemon/session/binding/get', reason: '系统自动/设备内部：非人工治理' },
  { method: 'daemon/session/contextReset', reason: '系统自动/设备内部：非人工治理' },
  { method: 'daemon/session/taskEventsCatchUp', reason: '系统自动/设备内部：非人工治理' },
  { method: 'daemon/task/briefingDue', reason: '系统自动/设备内部：非人工治理' },
  { method: 'daemon/task/cleanupCandidates', reason: '系统自动/设备内部：非人工治理' },
  { method: 'memory/delete', reason: '归属个人且不敏感：不记' },
  { method: 'memory/get', reason: '纯读：不改变状态' },
  { method: 'memory/list', reason: '纯读：不改变状态' },
  { method: 'memory/record', reason: '归属个人且不敏感：不记' },
  { method: 'memory/restore', reason: '归属个人且不敏感：不记' },
  { method: 'memory/review', reason: '归属个人且不敏感：不记' },
  { method: 'modelPerformance/list', reason: '纯读：不改变状态' },
  { method: 'modelPerformance/summary', reason: '纯读：不改变状态' },
  {
    method: 'oidc/ssoTicket',
    reason: '沿用已登录会话签发一次性交接票据，不改变访问权；OIDC 登录在浏览器链路完成',
  },
  { method: 'pullRequest/close', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'pullRequest/create', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'pullRequest/list', reason: '纯读：不改变状态' },
  { method: 'pullRequest/listComputers', reason: '纯读：不改变状态' },
  { method: 'pullRequest/merge', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'pullRequest/update', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'pullRequest/resolveLinks', reason: '纯读：不改变状态' },
  { method: 'pullRequest/view', reason: '纯读：不改变状态' },
  { method: 'search/status', reason: '纯读：不改变状态' },
  { method: 'session/abandon', reason: '会话日常操作：不敏感' },
  { method: 'session/close', reason: '会话日常操作：不敏感' },
  { method: 'session/contextUsage', reason: '纯读：不改变状态' },
  { method: 'session/runtimeInfo', reason: '纯读：不改变状态' },
  { method: 'session/get', reason: '纯读：不改变状态' },
  { method: 'session/gitStatus', reason: '纯读：不改变状态' },
  { method: 'session/interrupt', reason: '会话日常操作：不敏感' },
  { method: 'session/list', reason: '纯读：不改变状态' },
  { method: 'session/messages', reason: '纯读：不改变状态' },
  { method: 'session/status', reason: '纯读：不改变状态' },
  { method: 'task/close', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'task/create', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'task/get', reason: '纯读：不改变状态' },
  { method: 'task/getLatestRecurringInstance', reason: '纯读：不改变状态' },
  { method: 'task/getCredentials', reason: '纯读：不改变状态' },
  { method: 'task/getEvents', reason: '纯读：不改变状态' },
  { method: 'task/list', reason: '纯读：不改变状态' },
  { method: 'task/markReadThrough', reason: '归属个人且不敏感：不记' },
  { method: 'task/reopen', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'task/search', reason: '纯读：不改变状态' },
  { method: 'task/setAutoFollowUp', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'task/setParent', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  { method: 'task/setPinned', reason: '个人偏好：不记' },
  { method: 'task/setWatching', reason: '归属个人且不敏感：不记' },
  { method: 'task/trigger', reason: '任务内容/协作：由 taskEvents 承接，不重复记录' },
  {
    method: 'task/update',
    reason: '任务内容/协作由 taskEvents 承接；团队变更另写 task/setTeam 治理审计',
  },
  { method: 'usage/generate', reason: '纯读：不改变状态' },
  { method: 'usage/ccusageInstall', reason: '系统自动/设备内部：非人工治理' },
  { method: 'usage/ccusageStatus', reason: '纯读：不改变状态' },
  { method: 'workfile/create', reason: '内容型/非治理：不记' },
  { method: 'workfile/upload/start', reason: '内容型/非治理：大文件上传入口，不记' },
  { method: 'workfile/upload/cancel', reason: '内容型/非治理：取消上传，不记' },
  { method: 'workfile/get', reason: '纯读：不改变状态' },
]

export const system: AuditDomain = { audited, excluded }
