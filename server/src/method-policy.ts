/**
 * 每个方法一条访问策略：谁能认证（audience）+ 要不要特权门（gate）。
 *
 * 只放这两个会互相漂移的字段：业务范围（owner/成员/任务状态）在 handler，
 * 读范围在 repo-read-scope.ts，只读演示账号在 read-only.ts，handler 由各 route 模块注册。
 * Router 是唯一读取方；业务模块不 import 本文件。
 */
import type { SERVER_METHODS } from './methods.js'

type ServerMethod = (typeof SERVER_METHODS)[number]

export type RouteAudience =
  | 'public'
  | 'enrollment'
  | 'human'
  | 'computer'
  | 'human-or-agent'
  | 'superadmin'

/** 不在 SERVER_METHODS 里、但需要一条策略的动态入口。 */
export const EXTRA_METHODS = [
  'acceptance/terminateWorker',
  'acceptance/terminateDaemon',
  'acceptance/restartDaemonGracefully',
  'attachment/upload',
  'workfile/read',
  'workfile/upload/chunk',
] as const

export type ExtraMethod = (typeof EXTRA_METHODS)[number]
export type MethodKey = ServerMethod | ExtraMethod

export type MethodPolicy =
  | { audience: 'public' | 'enrollment' | 'computer'; gate: 'none' }
  | { audience: 'human'; gate: 'human' }
  | { audience: 'superadmin'; gate: 'superadmin' }
  | { audience: 'human-or-agent'; gate: 'none' | 'human-or-privileged' }

export const METHOD_POLICY = {
  'auth/bootstrap': { audience: 'public', gate: 'none' },
  'auth/changePassword': { audience: 'human', gate: 'human' },
  'auth/completeInvite': { audience: 'public', gate: 'none' },
  'auth/completePasswordReset': { audience: 'public', gate: 'none' },
  'auth/login': { audience: 'public', gate: 'none' },
  'auth/logout': { audience: 'public', gate: 'none' },
  'auth/me': { audience: 'human', gate: 'human' },
  'bootstrap/daemonInstallConfig': { audience: 'public', gate: 'none' },
  'audit/list': { audience: 'human-or-agent', gate: 'none' },
  'audit/methods': { audience: 'human-or-agent', gate: 'none' },
  'agent/create': { audience: 'human-or-agent', gate: 'none' },
  'agent/delete': { audience: 'human', gate: 'human' },
  'agent/get': { audience: 'human-or-agent', gate: 'none' },
  'agent/list': { audience: 'human-or-agent', gate: 'none' },
  'agent/modelOptions': { audience: 'human', gate: 'human' },
  'agent/selfTest': { audience: 'human', gate: 'human' },
  'agent/update': { audience: 'human-or-agent', gate: 'none' },
  'antigravity/authCancel': { audience: 'human', gate: 'human' },
  'antigravity/authLogout': { audience: 'human', gate: 'human' },
  'antigravity/authStart': { audience: 'human', gate: 'human' },
  'antigravity/authSubmitCode': { audience: 'human', gate: 'human' },
  'codebuddy/authCancel': { audience: 'human', gate: 'human' },
  'codebuddy/authLogout': { audience: 'human', gate: 'human' },
  'codebuddy/authStart': { audience: 'human', gate: 'human' },
  'codebuddy/authStatus': { audience: 'human', gate: 'human' },
  'attachment/get': { audience: 'human-or-agent', gate: 'none' },
  'comment/create': { audience: 'human-or-agent', gate: 'none' },
  'computer/create': { audience: 'human', gate: 'human' },
  'computer/delete': { audience: 'human', gate: 'human' },
  'computer/dependencyInstall': { audience: 'human', gate: 'human' },
  'computer/get': { audience: 'human-or-agent', gate: 'none' },
  'computer/giteaClear': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'computer/giteaConfigure': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'computer/gitKeyGenerate': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'computer/gitKeyStatus': { audience: 'human-or-agent', gate: 'none' },
  'computer/giteaStatus': { audience: 'human-or-agent', gate: 'none' },
  'computer/installConfig': { audience: 'human', gate: 'human' },
  'computer/list': { audience: 'human-or-agent', gate: 'none' },
  'computer/rename': { audience: 'human', gate: 'human' },
  'computer/resource': { audience: 'human-or-agent', gate: 'none' },
  'computer/runtimeInfo': { audience: 'human-or-agent', gate: 'none' },
  'computer/runtimeCredential': { audience: 'human', gate: 'human' },
  'computer/runtimeProbe': { audience: 'human', gate: 'human' },
  'computer/runtimeInstall': { audience: 'human', gate: 'human' },
  'computer/skillList': { audience: 'human-or-agent', gate: 'none' },
  'computer/skillRead': { audience: 'human-or-agent', gate: 'none' },
  'computer/status': { audience: 'human-or-agent', gate: 'none' },
  'computer/upgradeDaemon': { audience: 'human', gate: 'human' },
  'credential/create': { audience: 'human-or-agent', gate: 'none' },
  'credential/createTemporary': { audience: 'human-or-agent', gate: 'none' },
  'credential/createTemporaryFromModelProvider': {
    audience: 'human-or-agent',
    gate: 'human-or-privileged',
  },
  'credential/delete': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'credential/get': { audience: 'human-or-agent', gate: 'none' },
  'credential/list': { audience: 'human-or-agent', gate: 'none' },
  'credential/reveal': { audience: 'human-or-agent', gate: 'none' },
  'credential/update': { audience: 'human-or-agent', gate: 'none' },
  'credential/usage': { audience: 'human-or-agent', gate: 'none' },
  'file/createAccessUrl': { audience: 'human', gate: 'human' },
  'file/getMetadata': { audience: 'human', gate: 'human' },
  'gitea/ensureOrg': { audience: 'superadmin', gate: 'superadmin' },
  'gitea/orgStatus': { audience: 'superadmin', gate: 'superadmin' },
  'gitea/syncAll': { audience: 'superadmin', gate: 'superadmin' },
  'gitea/syncStatus': { audience: 'superadmin', gate: 'superadmin' },
  'gitea/syncSelf': { audience: 'human', gate: 'human' },
  'gitea/testConnection': { audience: 'superadmin', gate: 'superadmin' },
  'daemon/computer/enroll': { audience: 'enrollment', gate: 'none' },
  'daemon/computer/prepareInstallConfig': { audience: 'public', gate: 'none' },
  'daemon/computer/info': { audience: 'computer', gate: 'none' },
  'daemon/computer/heartbeat': { audience: 'computer', gate: 'none' },
  'daemon/credential/materialize': { audience: 'computer', gate: 'none' },
  'daemon/executionContext/get': { audience: 'computer', gate: 'none' },
  'daemon/desktop/sync': { audience: 'computer', gate: 'none' },
  'daemon/provider/materialize': { audience: 'computer', gate: 'none' },
  'daemon/session/binding/get': { audience: 'computer', gate: 'none' },
  'daemon/session/contextReset': { audience: 'computer', gate: 'none' },
  'daemon/session/taskEventsCatchUp': { audience: 'computer', gate: 'none' },
  'daemon/task/briefingDue': { audience: 'computer', gate: 'none' },
  'daemon/task/cleanupCandidates': { audience: 'computer', gate: 'none' },
  'memory/delete': { audience: 'human-or-agent', gate: 'none' },
  'memory/get': { audience: 'human-or-agent', gate: 'none' },
  'memory/list': { audience: 'human-or-agent', gate: 'none' },
  'memory/record': { audience: 'human-or-agent', gate: 'none' },
  'memory/restore': { audience: 'human-or-agent', gate: 'none' },
  'memory/review': { audience: 'human-or-agent', gate: 'none' },
  'oidc/ssoTicket': { audience: 'human', gate: 'human' },
  'modelPerformance/list': { audience: 'human', gate: 'human' },
  'modelPerformance/summary': { audience: 'human', gate: 'human' },
  'modelProvider/create': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'modelProvider/delete': { audience: 'human', gate: 'human' },
  'modelProvider/get': { audience: 'human-or-agent', gate: 'none' },
  'modelProvider/list': { audience: 'human-or-agent', gate: 'none' },
  'modelProvider/reveal': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'modelProvider/update': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'modelProvider/selfTest': { audience: 'human', gate: 'human' },
  'programToken/create': { audience: 'human', gate: 'human' },
  'programToken/list': { audience: 'human', gate: 'human' },
  'programToken/reveal': { audience: 'human', gate: 'human' },
  'programToken/revoke': { audience: 'human', gate: 'human' },
  'pullRequest/close': { audience: 'human-or-agent', gate: 'none' },
  'pullRequest/create': { audience: 'human-or-agent', gate: 'none' },
  'pullRequest/list': { audience: 'human-or-agent', gate: 'none' },
  'pullRequest/listComputers': { audience: 'human', gate: 'human' },
  'pullRequest/merge': { audience: 'human-or-agent', gate: 'none' },
  'pullRequest/update': { audience: 'human-or-agent', gate: 'none' },
  'pullRequest/resolveLinks': { audience: 'human-or-agent', gate: 'none' },
  'pullRequest/view': { audience: 'human-or-agent', gate: 'none' },
  'repo/create': { audience: 'human-or-agent', gate: 'none' },
  'repo/delete': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'repo/get': { audience: 'human-or-agent', gate: 'none' },
  'repo/list': { audience: 'human-or-agent', gate: 'none' },
  'repo/provision': { audience: 'human', gate: 'human' },
  'repo/pushMirrorAdd': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'repo/pushMirrorDelete': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'repo/pushMirrorGet': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'repo/pushMirrorSync': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'repo/setArchived': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'repo/setPinned': { audience: 'human', gate: 'human' },
  'repo/update': { audience: 'human-or-agent', gate: 'none' },
  'search/rebuild': { audience: 'superadmin', gate: 'superadmin' },
  'search/status': { audience: 'superadmin', gate: 'superadmin' },
  'serverConfig/list': { audience: 'superadmin', gate: 'superadmin' },
  'serverConfig/update': { audience: 'superadmin', gate: 'superadmin' },
  'session/abandon': { audience: 'human-or-agent', gate: 'none' },
  'session/close': { audience: 'human-or-agent', gate: 'none' },
  'session/contextUsage': { audience: 'human-or-agent', gate: 'none' },
  'session/runtimeInfo': { audience: 'human', gate: 'human' },
  'session/get': { audience: 'human-or-agent', gate: 'none' },
  'session/gitStatus': { audience: 'human-or-agent', gate: 'none' },
  'session/interrupt': { audience: 'human-or-agent', gate: 'none' },
  'session/list': { audience: 'human-or-agent', gate: 'none' },
  'session/messages': { audience: 'human-or-agent', gate: 'none' },
  'session/status': { audience: 'human', gate: 'human' },
  'task/close': { audience: 'human-or-agent', gate: 'none' },
  'task/create': { audience: 'human-or-agent', gate: 'none' },
  'team/create': { audience: 'human-or-agent', gate: 'none' },
  'team/delete': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'team/get': { audience: 'human-or-agent', gate: 'none' },
  'team/list': { audience: 'human-or-agent', gate: 'none' },
  'team/update': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'team/addMember': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'team/removeMember': { audience: 'human-or-agent', gate: 'human-or-privileged' },
  'team/giteaAccess': { audience: 'human', gate: 'human' },
  'team/syncGiteaAccess': { audience: 'human', gate: 'human' },
  'team/addAgent': { audience: 'human-or-agent', gate: 'none' },
  'team/removeAgent': { audience: 'human-or-agent', gate: 'none' },
  'task/get': { audience: 'human-or-agent', gate: 'none' },
  'task/getLatestRecurringInstance': { audience: 'human-or-agent', gate: 'none' },
  'task/getCredentials': { audience: 'human', gate: 'human' },
  'task/getEvents': { audience: 'human-or-agent', gate: 'none' },
  'task/authorizeCredential': { audience: 'human-or-agent', gate: 'none' },
  'task/revokeCredential': { audience: 'human-or-agent', gate: 'none' },
  'task/list': { audience: 'human-or-agent', gate: 'none' },
  'task/markReadThrough': { audience: 'human-or-agent', gate: 'none' },
  'task/reopen': { audience: 'human-or-agent', gate: 'none' },
  'task/search': { audience: 'human-or-agent', gate: 'none' },
  'task/setAutoFollowUp': { audience: 'human-or-agent', gate: 'none' },
  'task/setOwner': { audience: 'human-or-agent', gate: 'none' },
  'task/setParent': { audience: 'human-or-agent', gate: 'none' },
  'task/setPinned': { audience: 'human-or-agent', gate: 'none' },
  'task/setWatching': { audience: 'human-or-agent', gate: 'none' },
  'task/trigger': { audience: 'human-or-agent', gate: 'none' },
  'task/update': { audience: 'human-or-agent', gate: 'none' },
  'usage/generate': { audience: 'human', gate: 'human' },
  'usage/ccusageInstall': { audience: 'human', gate: 'human' },
  'usage/ccusageStatus': { audience: 'human', gate: 'human' },
  'user/createInvite': { audience: 'human', gate: 'human' },
  'user/createPasswordReset': { audience: 'superadmin', gate: 'superadmin' },
  'user/disable': { audience: 'superadmin', gate: 'superadmin' },
  'user/list': { audience: 'human', gate: 'human' },
  'user/listAccountActions': { audience: 'human', gate: 'human' },
  'user/revokeAccountAction': { audience: 'human', gate: 'human' },
  'user/revokeSessions': { audience: 'human', gate: 'human' },
  'user/setReadOnly': { audience: 'superadmin', gate: 'superadmin' },
  'user/setSuperAdmin': { audience: 'superadmin', gate: 'superadmin' },
  'workfile/create': { audience: 'human-or-agent', gate: 'none' },
  'workfile/upload/start': { audience: 'human', gate: 'human' },
  'workfile/upload/cancel': { audience: 'human', gate: 'human' },
  'workfile/upload/chunk': { audience: 'human', gate: 'human' },
  'workfile/get': { audience: 'computer', gate: 'none' },
  // 动态入口
  'acceptance/terminateWorker': { audience: 'human', gate: 'human' },
  'acceptance/terminateDaemon': { audience: 'human', gate: 'human' },
  'acceptance/restartDaemonGracefully': { audience: 'human', gate: 'human' },
  'attachment/upload': { audience: 'human-or-agent', gate: 'none' },
  'workfile/read': { audience: 'computer', gate: 'none' },
} satisfies Record<MethodKey, MethodPolicy>

/**
 * 程序令牌能调用的方法（穷举白名单）。
 *
 * - **未列出的方法一律 `ProgramScopeDenied` 403**，包括 `user/list`（全局账号目录；人员解析用
 *   `team/get` 的 `owner` + `members[{userId, displayName, account, status}]`）。
 * - 只放"外部事件 → 任务 → Agent 接手 → 回写"这条链路上的方法；凭证、账号、平台治理、
 *   团队/仓库创建都不在链路上。
 * - **新增业务方法默认不可用**；确实需要程序用时，在这里加一行，并在提案/注释写清场景，单独 review。
 */
export const PROGRAM_TOKEN_METHODS: ReadonlySet<MethodKey> = new Set([
  'task/create',
  'task/get',
  'task/getLatestRecurringInstance',
  'task/getEvents',
  'task/list',
  'task/search',
  'task/update',
  'task/close',
  'task/reopen',
  'task/trigger',
  'task/setOwner',
  'task/setParent',
  'task/setPinned',
  'task/setWatching',
  'task/setAutoFollowUp',
  'comment/create',
  'attachment/upload',
  'attachment/get',
  'team/list',
  'team/get',
  'repo/list',
  'repo/get',
  'agent/list',
  'agent/get',
  'computer/list',
  'computer/get',
  'pullRequest/list',
  'pullRequest/view',
])

/** 程序令牌白名单判定（入口校验用；`method` 是运行时字符串）。 */
export function isProgramTokenMethod(method: string): boolean {
  return PROGRAM_TOKEN_METHODS.has(method as MethodKey)
}

export function methodPolicyOf(method: string): MethodPolicy {
  const policy = (METHOD_POLICY as Record<string, MethodPolicy | undefined>)[method]
  if (!policy) throw new Error(`UnclassifiedMethod:${method}`)
  return policy
}

export function audienceOf(method: string): RouteAudience {
  return methodPolicyOf(method).audience
}
