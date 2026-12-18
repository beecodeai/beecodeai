import { eq } from 'drizzle-orm'
import { objectNotFound } from './business-shared.js'
import { repos, teams } from './db/schema.js'
import type { SERVER_METHODS } from './methods.js'
import {
  canReadRepo,
  canReadTeam,
  repoExists,
  repoPermissionDenied,
  resolveRepoReadActor,
  taskReadTarget,
} from './repo-visibility.js'
import { assertSessionAccess } from './resource-access.js'
import { type HandlerCtx, RpcError } from './rpc.js'

/**
 * 每个 SERVER_METHOD 的读权限挂法（单一注册表）。
 * - none：不读代码库内容（写、daemon 通道、系统方法等）。
 * - query-filtered：handler 内部把可见 repo 集合下推到查询/搜索（Router 不代劳）。
 * - repo / task：按 id 解析资源归属库后判定。
 *
 * 用 satisfies 强制穷举：新增 SERVER_METHOD 而漏分类会在 typecheck 直接失败（fail-closed）。
 * 本轮只覆盖 task / repo 两类资源（Boss 2026-09-24 定稿 v6.1）。
 */
export type ReadScope =
  | { kind: 'none' }
  | { kind: 'query-filtered' }
  | { kind: 'repo'; param: string }
  | { kind: 'task'; param: string }
  | { kind: 'session'; param: string; allowSystemTest?: boolean }

type ServerMethod = (typeof SERVER_METHODS)[number]

export const REPO_READ_SCOPE = {
  'auth/bootstrap': { kind: 'none' },
  'auth/changePassword': { kind: 'none' },
  'auth/completeInvite': { kind: 'none' },
  'auth/completePasswordReset': { kind: 'none' },
  'auth/login': { kind: 'none' },
  'auth/logout': { kind: 'none' },
  'auth/me': { kind: 'none' },
  'bootstrap/daemonInstallConfig': { kind: 'none' },
  'audit/list': { kind: 'none' },
  'audit/methods': { kind: 'none' },
  'agent/create': { kind: 'none' },
  'agent/delete': { kind: 'none' },
  'agent/get': { kind: 'none' },
  'agent/list': { kind: 'none' },
  'agent/modelOptions': { kind: 'none' },
  'agent/selfTest': { kind: 'none' },
  'agent/update': { kind: 'none' },
  'antigravity/authCancel': { kind: 'none' },
  'antigravity/authLogout': { kind: 'none' },
  'antigravity/authStart': { kind: 'none' },
  'antigravity/authSubmitCode': { kind: 'none' },
  'codebuddy/authCancel': { kind: 'none' },
  'codebuddy/authLogout': { kind: 'none' },
  'codebuddy/authStart': { kind: 'none' },
  'codebuddy/authStatus': { kind: 'none' },
  'attachment/get': { kind: 'none' },
  'comment/create': { kind: 'none' },
  'team/create': { kind: 'none' },
  'team/list': { kind: 'none' },
  'team/get': { kind: 'none' },
  'team/update': { kind: 'none' },
  'team/delete': { kind: 'none' },
  'team/addMember': { kind: 'none' },
  'team/removeMember': { kind: 'none' },
  'team/giteaAccess': { kind: 'none' },
  'team/syncGiteaAccess': { kind: 'none' },
  'team/addAgent': { kind: 'none' },
  'team/removeAgent': { kind: 'none' },
  'computer/create': { kind: 'none' },
  'computer/delete': { kind: 'none' },
  'computer/get': { kind: 'none' },
  'computer/giteaConfigure': { kind: 'none' },
  'computer/gitKeyGenerate': { kind: 'none' },
  'computer/gitKeyStatus': { kind: 'none' },
  'computer/giteaStatus': { kind: 'none' },
  'computer/giteaClear': { kind: 'none' },
  'computer/installConfig': { kind: 'none' },
  'computer/list': { kind: 'none' },
  'computer/rename': { kind: 'none' },
  'computer/resource': { kind: 'none' },
  'computer/runtimeInfo': { kind: 'none' },
  'computer/runtimeCredential': { kind: 'none' },
  'computer/runtimeProbe': { kind: 'none' },
  'computer/runtimeInstall': { kind: 'none' },
  'computer/dependencyInstall': { kind: 'none' },
  'computer/skillList': { kind: 'none' },
  'computer/skillRead': { kind: 'none' },
  'computer/status': { kind: 'none' },
  'computer/upgradeDaemon': { kind: 'none' },
  'credential/create': { kind: 'none' },
  'credential/createTemporary': { kind: 'none' },
  'credential/createTemporaryFromModelProvider': { kind: 'none' },
  'credential/delete': { kind: 'none' },
  'credential/get': { kind: 'none' },
  'credential/list': { kind: 'none' },
  'credential/reveal': { kind: 'none' },
  'credential/update': { kind: 'none' },
  'credential/usage': { kind: 'none' },
  'file/createAccessUrl': { kind: 'none' },
  'file/getMetadata': { kind: 'none' },
  'gitea/ensureOrg': { kind: 'none' },
  'gitea/orgStatus': { kind: 'none' },
  'gitea/syncAll': { kind: 'none' },
  'gitea/syncStatus': { kind: 'none' },
  'gitea/syncSelf': { kind: 'none' },
  'gitea/testConnection': { kind: 'none' },
  // ── 控制通道有意例外（合同）：enroll / 隧道注册 / heartbeat / desktop/sync / cleanupCandidates
  //    保持 none，不授予数据访问；仅用于 best-effort 下发停止、状态与本地清理。
  // 5 个数据/执行 RPC 复用 session scope（Agent 语义 = canUseRepo）；system 团队任务走任务 ACL 豁免。
  'daemon/computer/enroll': { kind: 'none' },
  'daemon/computer/prepareInstallConfig': { kind: 'none' },
  'daemon/computer/info': { kind: 'none' },
  'daemon/computer/heartbeat': { kind: 'none' },
  'daemon/credential/materialize': { kind: 'session', param: 'sessionId', allowSystemTest: true },
  'daemon/executionContext/get': { kind: 'session', param: 'sessionId', allowSystemTest: true },
  'daemon/desktop/sync': { kind: 'none' },
  'daemon/provider/materialize': { kind: 'session', param: 'sessionId', allowSystemTest: true },
  'daemon/session/binding/get': { kind: 'session', param: 'sessionId', allowSystemTest: true },
  'daemon/session/contextReset': { kind: 'session', param: 'sessionId', allowSystemTest: true },
  'daemon/session/taskEventsCatchUp': {
    kind: 'session',
    param: 'sessionId',
    allowSystemTest: true,
  },
  // 只返回聚合状态和事件 id，不返回评论正文；会话归属由 handler 的 assertSessionComputer 校验。
  'daemon/task/briefingDue': { kind: 'none' },
  'daemon/task/cleanupCandidates': { kind: 'none' },
  'memory/delete': { kind: 'none' },
  'memory/get': { kind: 'none' },
  'memory/list': { kind: 'none' },
  'memory/record': { kind: 'none' },
  'memory/restore': { kind: 'none' },
  'memory/review': { kind: 'none' },
  'modelPerformance/list': { kind: 'none' },
  'modelPerformance/summary': { kind: 'none' },
  'modelProvider/create': { kind: 'none' },
  'modelProvider/delete': { kind: 'none' },
  'modelProvider/get': { kind: 'none' },
  'modelProvider/list': { kind: 'none' },
  'modelProvider/reveal': { kind: 'none' },
  'modelProvider/update': { kind: 'none' },
  'modelProvider/selfTest': { kind: 'none' },
  'oidc/ssoTicket': { kind: 'none' },
  'pullRequest/close': { kind: 'none' },
  'pullRequest/create': { kind: 'repo', param: 'repoId' },
  'pullRequest/list': { kind: 'none' },
  'pullRequest/listComputers': { kind: 'none' },
  'pullRequest/merge': { kind: 'none' },
  'pullRequest/update': { kind: 'none' },
  'pullRequest/resolveLinks': { kind: 'none' },
  'pullRequest/view': { kind: 'none' },
  'repo/create': { kind: 'none' },
  'repo/delete': { kind: 'none' },
  'repo/get': { kind: 'repo', param: 'id' },
  'repo/list': { kind: 'query-filtered' },
  'repo/provision': { kind: 'repo', param: 'id' },
  'repo/pushMirrorAdd': { kind: 'repo', param: 'repoId' },
  'repo/pushMirrorDelete': { kind: 'repo', param: 'repoId' },
  'repo/pushMirrorGet': { kind: 'repo', param: 'repoId' },
  'repo/pushMirrorSync': { kind: 'repo', param: 'repoId' },
  'repo/setArchived': { kind: 'repo', param: 'id' },
  'repo/setPinned': { kind: 'repo', param: 'id' },
  'repo/update': { kind: 'none' },
  'search/rebuild': { kind: 'none' },
  'search/status': { kind: 'none' },
  'serverConfig/list': { kind: 'none' },
  'serverConfig/update': { kind: 'none' },
  'session/abandon': { kind: 'session', param: 'sessionId' },
  'session/close': { kind: 'session', param: 'sessionId' },
  'session/contextUsage': { kind: 'session', param: 'sessionId' },
  'session/runtimeInfo': { kind: 'session', param: 'sessionId' },
  'session/get': { kind: 'session', param: 'sessionId' },
  'session/gitStatus': { kind: 'session', param: 'sessionId' },
  'session/interrupt': { kind: 'session', param: 'sessionId' },
  'session/list': { kind: 'query-filtered' },
  'session/messages': { kind: 'session', param: 'sessionId' },
  'session/status': { kind: 'session', param: 'sessionId' },
  'task/close': { kind: 'none' },
  'task/create': { kind: 'none' },
  'task/get': { kind: 'task', param: 'id' },
  'task/getLatestRecurringInstance': { kind: 'task', param: 'id' },
  'task/getCredentials': { kind: 'task', param: 'id' },
  'task/getEvents': { kind: 'task', param: 'taskId' },
  'task/authorizeCredential': { kind: 'task', param: 'taskId' },
  'task/revokeCredential': { kind: 'task', param: 'taskId' },
  'task/list': { kind: 'query-filtered' },
  'task/markReadThrough': { kind: 'none' },
  'task/reopen': { kind: 'none' },
  'task/search': { kind: 'query-filtered' },
  'task/setAutoFollowUp': { kind: 'none' },
  'task/setOwner': { kind: 'task', param: 'id' },
  'task/setParent': { kind: 'none' },
  'task/setPinned': { kind: 'none' },
  'task/setWatching': { kind: 'none' },
  'task/trigger': { kind: 'none' },
  'task/update': { kind: 'none' },
  'usage/generate': { kind: 'none' },
  'usage/ccusageInstall': { kind: 'none' },
  'usage/ccusageStatus': { kind: 'none' },
  'user/createInvite': { kind: 'none' },
  'user/createPasswordReset': { kind: 'none' },
  'user/disable': { kind: 'none' },
  'programToken/create': { kind: 'none' },
  'programToken/list': { kind: 'none' },
  'programToken/reveal': { kind: 'none' },
  'programToken/revoke': { kind: 'none' },
  'user/list': { kind: 'none' },
  'user/listAccountActions': { kind: 'none' },
  'user/revokeAccountAction': { kind: 'none' },
  'user/revokeSessions': { kind: 'none' },
  'user/setReadOnly': { kind: 'none' },
  'user/setSuperAdmin': { kind: 'none' },
  'workfile/create': { kind: 'session', param: 'sessionId' },
  'workfile/upload/start': { kind: 'none' },
  'workfile/upload/cancel': { kind: 'none' },
  // 归属判定在 handler 内（与 workfile/read 共用 loadReadableWorkfile）。
  'workfile/get': { kind: 'none' },
} satisfies Record<ServerMethod, ReadScope>

function positiveIntParam(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export async function assertRepoReadScope(
  ctx: HandlerCtx,
  method: string,
  params: Record<string, unknown>,
): Promise<void> {
  const scope = (REPO_READ_SCOPE as Record<string, ReadScope | undefined>)[method]
  // 非标准 SERVER_METHOD 的动态路由（acceptance-only / 测试注入）不参与读判定；
  // 标准方法漏分类由 satisfies 在编译期拦截。
  if (!scope) return
  if (scope.kind === 'none' || scope.kind === 'query-filtered') return
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', '需要登录')
  if (scope.kind === 'repo') {
    const repoId = positiveIntParam(params[scope.param])
    if (repoId === undefined) return
    // 先判存在：不存在时交给原 handler 返回 404，不能误判成 403。
    if (!(await repoExists(ctx.deps.db.orm, repoId))) return
    const [repo] = await ctx.deps.db.orm
      .select({ system: teams.isSystem })
      .from(repos)
      .innerJoin(teams, eq(teams.id, repos.teamId))
      .where(eq(repos.id, repoId))
      .limit(1)
    // system 团队/库对用户隐藏：交给 handler 统一 404，不能先返回 403。
    if (repo?.system === true) return
    if (!(await canReadRepo(ctx.deps.db.orm, actor, repoId))) repoPermissionDenied()
    return
  }
  if (scope.kind === 'session') {
    const sessionId = positiveIntParam(params[scope.param])
    if (sessionId === undefined) return
    await assertSessionAccess(ctx.deps.db.orm, actor, sessionId, {
      human: ctx.humanPrincipal !== undefined,
      ...(scope.allowSystemTest === undefined ? {} : { allowSystemTest: scope.allowSystemTest }),
    })
    return
  }
  const taskId = positiveIntParam(params[scope.param])
  if (taskId === undefined) return
  const target = await taskReadTarget(ctx.deps.db.orm, taskId)
  if (!target) return
  if (target.repoDeleted || target.teamDeleted) objectNotFound('task', taskId)
  // system 团队是隐藏自检域：与会话 RPC 的 allowSystemTest 同一豁免。
  if (target.teamIsSystem) return
  if (!(await canReadTeam(ctx.deps.db.orm, actor, target.teamId))) repoPermissionDenied()
}
