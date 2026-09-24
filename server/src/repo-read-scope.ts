import type { SERVER_METHODS } from './methods.js'
import {
  attachmentReadAccess,
  canReadRepo,
  fileRefReadAccess,
  repoIdForCredential,
  repoPermissionDenied,
  resolveRepoReadActor,
  sessionTaskTarget,
  taskReadTarget,
} from './repo-visibility.js'
import { type HandlerCtx, RpcError } from './rpc.js'

/**
 * 每个 SERVER_METHOD 的读权限挂法（单一注册表）。
 * - none：不读代码库内容（写、daemon 通道、系统方法等）。
 * - query-filtered：handler 内部把可见 repo 集合下推到查询/搜索（Router 不代劳）。
 * - repo/task/task-meta/session/attachment/file-ref/credential/task-or-session：按 id 解析资源后判定。
 *
 * 用 satisfies 强制穷举：新增 SERVER_METHOD 而漏分类会在 typecheck 直接失败（fail-closed）。
 * task-meta（task/get、task/getEvents）包含 D7「直接父 executor」窄授权；
 * 其余 session/attachment/file-ref/PR/modelPerformance 一律只按库可见性（窄授权不到库资源）。
 */
export type ReadScope =
  | { kind: 'none' }
  | { kind: 'query-filtered' }
  | { kind: 'repo'; param: string }
  | { kind: 'task'; param?: string }
  | { kind: 'session'; param: string }
  | { kind: 'attachment'; param: string }
  | { kind: 'file-ref'; param: string }
  | { kind: 'credential'; param: string }
  | { kind: 'task-or-session'; taskParam: string; sessionParam: string }

type ServerMethod = (typeof SERVER_METHODS)[number]

export const REPO_READ_SCOPE = {
  'auth/bootstrap': { kind: 'none' },
  'auth/changePassword': { kind: 'none' },
  'auth/completeInvite': { kind: 'none' },
  'auth/completePasswordReset': { kind: 'none' },
  'auth/login': { kind: 'none' },
  'auth/logout': { kind: 'none' },
  'auth/me': { kind: 'none' },
  'agent/copy': { kind: 'none' },
  'agent/create': { kind: 'none' },
  'agent/delete': { kind: 'none' },
  'agent/get': { kind: 'none' },
  'agent/list': { kind: 'none' },
  'agent/modelOptions': { kind: 'none' },
  'agent/selfTest': { kind: 'none' },
  'agent/update': { kind: 'none' },
  'codebuddy/authCancel': { kind: 'none' },
  'codebuddy/authStart': { kind: 'none' },
  'codebuddy/authStatus': { kind: 'none' },
  'attachment/deleteTemporaryContent': { kind: 'none' },
  'attachment/get': { kind: 'attachment', param: 'id' },
  'collection/create': { kind: 'none' },
  'collection/delete': { kind: 'none' },
  'collection/get': { kind: 'query-filtered' },
  'collection/list': { kind: 'query-filtered' },
  'collection/update': { kind: 'none' },
  'comment/create': { kind: 'none' },
  'computer/create': { kind: 'none' },
  'computer/delete': { kind: 'none' },
  'computer/get': { kind: 'none' },
  'computer/installConfig': { kind: 'none' },
  'computer/list': { kind: 'none' },
  'computer/rename': { kind: 'none' },
  'computer/resource': { kind: 'none' },
  'computer/runtimeInfo': { kind: 'none' },
  'computer/runtimeInstall': { kind: 'none' },
  'computer/skillList': { kind: 'none' },
  'computer/skillRead': { kind: 'none' },
  'computer/status': { kind: 'none' },
  'computer/upgradeDaemon': { kind: 'none' },
  'credential/copy': { kind: 'none' },
  'credential/create': { kind: 'none' },
  'credential/delete': { kind: 'none' },
  'credential/get': { kind: 'credential', param: 'id' },
  'credential/list': { kind: 'query-filtered' },
  'credential/update': { kind: 'none' },
  'file/createAccessUrl': { kind: 'file-ref', param: 'ref' },
  'daemon/computer/enroll': { kind: 'none' },
  'daemon/computer/heartbeat': { kind: 'none' },
  'daemon/credential/materialize': { kind: 'none' },
  'daemon/executionContext/get': { kind: 'none' },
  'daemon/hostSync': { kind: 'none' },
  'daemon/provider/materialize': { kind: 'none' },
  'daemon/session/binding/get': { kind: 'none' },
  'daemon/session/taskEventsCatchUp': { kind: 'none' },
  'memory/add': { kind: 'none' },
  'memory/edit': { kind: 'none' },
  'memory/forget': { kind: 'none' },
  'memory/list': { kind: 'query-filtered' },
  'memory/purge': { kind: 'none' },
  'memory/reinforce': { kind: 'none' },
  'memory/restore': { kind: 'none' },
  'memoryPool/bind': { kind: 'none' },
  'memoryPool/create': { kind: 'none' },
  'memoryPool/delete': { kind: 'none' },
  'memoryPool/get': { kind: 'none' },
  'memoryPool/list': { kind: 'none' },
  'memoryPool/merge': { kind: 'none' },
  'memoryPool/rename': { kind: 'none' },
  'modelPerformance/list': {
    kind: 'task-or-session',
    taskParam: 'taskId',
    sessionParam: 'sessionId',
  },
  'modelPerformance/summary': {
    kind: 'task-or-session',
    taskParam: 'taskId',
    sessionParam: 'sessionId',
  },
  'modelProvider/create': { kind: 'none' },
  'modelProvider/delete': { kind: 'none' },
  'modelProvider/get': { kind: 'none' },
  'modelProvider/list': { kind: 'none' },
  'modelProvider/update': { kind: 'none' },
  'modelProvider/selfTest': { kind: 'none' },
  'pullRequest/create': { kind: 'none' },
  'pullRequest/list': { kind: 'task' },
  'pullRequest/listComputers': { kind: 'task', param: 'taskId' },
  'pullRequest/merge': { kind: 'none' },
  'pullRequest/resolveLinks': { kind: 'none' },
  'pullRequest/view': { kind: 'task', param: 'taskId' },
  'repo/addAgent': { kind: 'none' },
  'repo/addMember': { kind: 'none' },
  'repo/create': { kind: 'none' },
  'repo/delete': { kind: 'none' },
  'repo/get': { kind: 'repo', param: 'id' },
  'repo/list': { kind: 'query-filtered' },
  'repo/removeAgent': { kind: 'none' },
  'repo/removeMember': { kind: 'none' },
  'repo/update': { kind: 'none' },
  'search/rebuild': { kind: 'none' },
  'search/status': { kind: 'none' },
  'server/health': { kind: 'none' },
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
  'task/changeRepo': { kind: 'none' },
  'task/get': { kind: 'task', param: 'id' },
  'task/getEvents': { kind: 'task', param: 'taskId' },
  'task/link': { kind: 'none' },
  'task/list': { kind: 'query-filtered' },
  'task/markReadThrough': { kind: 'none' },
  'task/reopen': { kind: 'none' },
  'task/search': { kind: 'query-filtered' },
  'task/setAutoFollowUp': { kind: 'none' },
  'task/setParent': { kind: 'none' },
  'task/setPinned': { kind: 'none' },
  'task/trigger': { kind: 'none' },
  'task/update': { kind: 'none' },
  'usage/generate': { kind: 'query-filtered' },
  'usage/ccusageInstall': { kind: 'none' },
  'usage/ccusageStatus': { kind: 'none' },
  'user/createInvite': { kind: 'none' },
  'user/createPasswordReset': { kind: 'none' },
  'user/disable': { kind: 'none' },
  'user/list': { kind: 'none' },
  'user/listAccountActions': { kind: 'none' },
  'user/revokeAccountAction': { kind: 'none' },
  'user/revokeSessions': { kind: 'none' },
  'user/setSuperAdmin': { kind: 'none' },
  'workfile/create': { kind: 'none' },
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
  // 标准方法漏分类由 satisfies Record<ServerMethod, ReadScope> 在编译期拦截。
  if (!scope) return
  if (scope.kind === 'none' || scope.kind === 'query-filtered') return
  const actor = await resolveRepoReadActor(ctx)
  if (!actor) throw new RpcError('AuthenticationRequired', 'Authentication is required')
  // db 延迟到确认请求带资源 id 后再取，未带资源的请求不触碰依赖。
  switch (scope.kind) {
    case 'repo': {
      const repoId = positiveIntParam(params[scope.param])
      if (repoId === undefined) return
      if (!(await canReadRepo(ctx.deps.db.orm, actor, repoId))) repoPermissionDenied()
      return
    }
    case 'task': {
      const taskId = scope.param
        ? positiveIntParam(params[scope.param])
        : ctx.agentPrincipal?.taskId
      if (taskId === undefined) return
      const target = await taskReadTarget(ctx.deps.db.orm, taskId)
      if (!target) return
      if (!(await canReadRepo(ctx.deps.db.orm, actor, target.repoId))) repoPermissionDenied()
      return
    }
    case 'session': {
      const sessionId = positiveIntParam(params[scope.param])
      if (sessionId === undefined) return
      const target = await sessionTaskTarget(ctx.deps.db.orm, sessionId)
      if (!target) return
      if (!(await canReadRepo(ctx.deps.db.orm, actor, target.repoId))) repoPermissionDenied()
      return
    }
    case 'credential': {
      const credentialId = positiveIntParam(params[scope.param])
      if (credentialId === undefined) return
      const repoId = await repoIdForCredential(ctx.deps.db.orm, credentialId)
      if (repoId === undefined) return
      if (!(await canReadRepo(ctx.deps.db.orm, actor, repoId))) repoPermissionDenied()
      return
    }
    case 'attachment': {
      const rawAttachmentId = params[scope.param]
      const attachmentId = typeof rawAttachmentId === 'string' ? rawAttachmentId : undefined
      if (attachmentId === undefined) return
      const access = await attachmentReadAccess(ctx.deps.db.orm, actor, attachmentId)
      if (access === 'denied') repoPermissionDenied()
      return
    }
    case 'file-ref': {
      const rawRef = params[scope.param]
      const ref = typeof rawRef === 'string' ? rawRef : undefined
      if (ref === undefined) return
      const access = await fileRefReadAccess(ctx.deps.db.orm, actor, ref)
      if (access === 'denied') repoPermissionDenied()
      return
    }
    case 'task-or-session': {
      const taskId = positiveIntParam(params[scope.taskParam])
      const sessionId = positiveIntParam(params[scope.sessionParam])
      const target =
        taskId !== undefined
          ? await taskReadTarget(ctx.deps.db.orm, taskId)
          : sessionId !== undefined
            ? await sessionTaskTarget(ctx.deps.db.orm, sessionId)
            : undefined
      if (!target) return
      if (!(await canReadRepo(ctx.deps.db.orm, actor, target.repoId))) repoPermissionDenied()
      return
    }
  }
}
