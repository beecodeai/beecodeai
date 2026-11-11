import { SERVER_METHODS } from './methods.js'

export type RouteAudience =
  | 'public'
  | 'enrollment'
  | 'human'
  | 'computer'
  | 'human-or-agent'
  | 'superadmin'

const PUBLIC = new Set<string>([
  'server/health',
  'daemon/computer/prepareInstallConfig',
  'auth/bootstrap',
  'auth/login',
  'auth/completeInvite',
  'auth/completePasswordReset',
  'auth/logout',
  'bootstrap/daemonInstallConfig',
])
const ENROLLMENT = new Set<string>(['daemon/computer/enroll'])
const COMPUTER = new Set<string>([
  'daemon/computer/heartbeat',
  'daemon/credential/materialize',
  'daemon/executionContext/get',
  'daemon/desktop/sync',
  'daemon/provider/materialize',
  'daemon/session/binding/get',
  'daemon/session/contextReset',
  'daemon/session/taskEventsCatchUp',
  'daemon/task/briefingDue',
  'daemon/task/cleanupCandidates',
])
/**
 * 系统级超管专属方法：放开即提权 / 账号接管 / 跨账号锁定 / 全局基础设施破坏或泄露密钥。
 * 其余方法一律按 human / human-or-agent 放开给 member（Boss 2026-09-19 裁决）。
 */
export const SUPERADMIN = new Set<string>([
  'user/disable',
  'user/createPasswordReset',
  'user/setReadOnly',
  'user/setSuperAdmin',
  'serverConfig/list',
  'serverConfig/update',
  'gitea/ensureOrg',
  'gitea/orgStatus',
  'gitea/syncAll',
  'gitea/syncStatus',
  'gitea/testConnection',
  'search/rebuild',
  'search/status',
])

// 新增的 gitea/syncSelf、team/giteaAccess、team/syncGiteaAccess 走默认 human；
// 业务 handler 仍会显式拒绝 Agent 凭证，单元测试锁定 audience。
// 本表只表达「凭证面」：这条 RPC 接受 Human Bearer 还是 Agent(Computer) 凭证。
// 业务授权（负责人/成员/超管等）由各 handler 承担，不在此表表达。
// 注意 SUPERADMIN 是唯一例外：它同时编码了「人类凭证 + 超管授权」，不是纯凭证档。
// audit/list 因需要 Agent 凭证（CLI 运维查询）而无法使用该档，超管授权留在 handler，
// 见 audit-routes.ts。
const HUMAN_OR_AGENT = new Set<string>([
  'audit/list',
  'audit/methods',
  'agent/create',
  'agent/get',
  'agent/list',
  'agent/update',
  'attachment/get',
  'comment/create',
  'team/create',
  'team/get',
  'team/list',
  'team/update',
  'team/addMember',
  'team/removeMember',
  'team/addAgent',
  'team/removeAgent',
  'computer/giteaClear',
  'computer/giteaConfigure',
  'computer/gitKeyGenerate',
  'computer/gitKeyStatus',
  'computer/giteaStatus',
  'credential/create',
  'credential/createTemporary',
  'credential/delete',
  'credential/get',
  'credential/list',
  'credential/reveal',
  'credential/update',
  'credential/usage',
  'memory/delete',
  'memory/get',
  'memory/list',
  'memory/record',
  'memory/restore',
  'memory/review',
  'modelProvider/create',
  'modelProvider/get',
  'modelProvider/list',
  'modelProvider/reveal',
  'modelProvider/update',
  'pullRequest/create',
  'pullRequest/list',
  'pullRequest/merge',
  'pullRequest/resolveLinks',
  'pullRequest/view',
  'repo/create',
  'repo/get',
  'repo/list',
  'repo/update',
  'session/abandon',
  'session/close',
  'session/contextUsage',
  'session/get',
  'session/gitStatus',
  'session/interrupt',
  'session/list',
  'session/messages',
  'task/close',
  'task/create',
  'task/get',
  'task/getEvents',
  'task/list',
  'task/markReadThrough',
  'task/reopen',
  'task/search',
  'task/setAutoFollowUp',
  'task/setOwner',
  'task/setParent',
  'task/setPinned',
  'task/setWatching',
  'task/trigger',
  'task/update',
  'workfile/create',
])

const routeAudience = new Map<string, RouteAudience>()
for (const method of SERVER_METHODS) routeAudience.set(method, 'human')
for (const method of [
  'acceptance/terminateWorker',
  'acceptance/terminateDaemon',
  'acceptance/restartDaemonGracefully',
])
  routeAudience.set(method, 'human')
for (const method of PUBLIC) routeAudience.set(method, 'public')
for (const method of ENROLLMENT) routeAudience.set(method, 'enrollment')
for (const method of COMPUTER) routeAudience.set(method, 'computer')
for (const method of HUMAN_OR_AGENT) routeAudience.set(method, 'human-or-agent')
for (const method of SUPERADMIN) routeAudience.set(method, 'superadmin')

export function audienceForServerMethod(method: string): RouteAudience {
  const audience = routeAudience.get(method)
  if (!audience) throw new Error(`UnclassifiedServerMethod:${method}`)
  return audience
}

export function serverAudienceEntries(): ReadonlyArray<readonly [string, RouteAudience]> {
  return [...routeAudience.entries()].sort(([left], [right]) => left.localeCompare(right))
}
