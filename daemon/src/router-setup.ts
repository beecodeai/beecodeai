import { z } from 'zod'
import { getEnv } from './env-config'
import { type AcceptanceOperations, createAcceptanceHandlers } from './handlers/acceptance'
import {
  handleAntigravityAuthCancel,
  handleAntigravityAuthLogout,
  handleAntigravityAuthStart,
  handleAntigravityAuthSubmitCode,
} from './handlers/antigravity-auth'
import {
  handleCodeBuddyAuthCancel,
  handleCodeBuddyAuthLogout,
  handleCodeBuddyAuthStart,
  handleCodeBuddyAuthStatus,
} from './handlers/codebuddy-auth'
import { handleDaemonResource } from './handlers/daemon-resource'
import { createGitKeyHandlers } from './handlers/git-key'
import { createGiteaHandlers } from './handlers/gitea'
import { createHeavyHandlers, type HeavyOperations } from './handlers/heavy'
import {
  createPerformanceListHandler,
  createPerformanceSummaryHandler,
  type PerformanceHandlerDependencies,
} from './handlers/performance'
import {
  createPullRequestExecutionHandlers,
  type PullRequestExecutionOperations,
} from './handlers/pull-request-execution'
import {
  handleAgentModelOptions,
  handleDependencyInstall,
  handleProviderSelfTest,
  handleRuntimeCredential,
  handleRuntimeInfo,
  handleRuntimeInstall,
  handleRuntimeProbe,
} from './handlers/runtime'
import {
  handleRuntimeWorkerAttach,
  handleRuntimeWorkerBootstrap,
  handleRuntimeWorkerInterruptUnsettled,
  handleRuntimeWorkerMessageCommitted,
  handleRuntimeWorkerStartupResult,
} from './handlers/runtime-worker'
import { handleSkillList, handleSkillRead } from './handlers/skill'
import { handleCcusageInstall, handleCcusageStatus, handleUsageGenerate } from './handlers/usage'
import { createWorkfileHandlers, type WorkfileOperations } from './handlers/workfile'
import { Methods } from './protocol'
import { getResourceGuard } from './resources/resource-guard-singleton'
import { Router } from './router'
import { RpcError, type RpcHandler } from './rpc'
import { createHeavyOperations } from './services/heavy-operations'
import { createDaemonSessionHandlers } from './session-manager/session-handlers'
import type { SessionManager } from './session-manager/session-manager'

export interface RouterSetupOptions {
  acceptanceOperations?: AcceptanceOperations
  sessionManager?: SessionManager
  heavyOperations?: HeavyOperations
  pullRequestOperations?: PullRequestExecutionOperations
  workfileOperations?: WorkfileOperations
  performance?: PerformanceHandlerDependencies
  getComputerIdentity?: () => { computerId: number; instanceId: string }
  getComputerConfig?: () => { computerId: number; serverUrl: string } | null
}

const unavailable =
  (name: string): RpcHandler =>
  async () => {
    throw new RpcError('SessionUnavailable', `${name} is unavailable`)
  }

const computerVerifySchema = z.object({
  computerId: z.number().int().positive().safe(),
  instanceId: z.string().min(1).max(200),
})

export function createRouter(options: RouterSetupOptions = {}): Router {
  const router = new Router()
  router.register(Methods.computer.verify, async (_ctx, raw) => {
    const identity = options.getComputerIdentity?.()
    if (!identity) throw new RpcError('SessionUnavailable', 'Computer identity is unavailable')
    const parsed = computerVerifySchema.safeParse(raw)
    if (!parsed.success) throw new RpcError('InvalidParams', 'Invalid Computer verify request')
    const { computerId, instanceId } = parsed.data
    if (computerId !== identity.computerId)
      throw new RpcError('ComputerIdentityMismatch', 'Computer identity does not match', {
        expectedComputerId: identity.computerId,
        actualComputerId: computerId,
      })
    if (instanceId !== identity.instanceId)
      throw new RpcError('DaemonInstanceMismatch', 'Daemon instance does not match', {
        expectedInstanceId: identity.instanceId,
        actualInstanceId: instanceId,
      })
    return { success: true }
  })
  router.register(Methods.skill.list, handleSkillList)
  router.register(Methods.skill.read, handleSkillRead)
  // 故障注入只给桌面验收目标：Android 接入器的 ENV 现在来自 APK 的 deployment，
  // 若 APK 代号是 acceptance，不能让宿主凭空多出终止 Worker / 退出接入器的能力。
  if (getEnv() === 'acceptance' && process.platform !== 'android' && options.acceptanceOperations) {
    const acceptance = createAcceptanceHandlers(options.acceptanceOperations)
    router.register(Methods.acceptance.terminateWorker, acceptance.terminateWorker)
    router.register(Methods.acceptance.terminateSelf, acceptance.terminateSelf)
    router.register(Methods.acceptance.terminateSelfGracefully, acceptance.terminateSelfGracefully)
  }

  const session = options.sessionManager
    ? createDaemonSessionHandlers(options.sessionManager)
    : {
        ensure: unavailable('session ensure'),
        stop: unavailable('session stop'),
        status: unavailable('session status'),
        eventsAvailable: unavailable('session event catch-up'),
        messages: unavailable('session messages'),
        messagesStream: unavailable('session message stream'),
        interrupt: unavailable('session interrupt'),
        close: unavailable('session close'),
        abandon: unavailable('session abandon'),
        requestReset: unavailable('session reset request'),
        gitStatus: unavailable('session git status'),
        contextUsage: unavailable('session context usage'),
        runtimeInfo: unavailable('session runtime info'),
        readUnread: unavailable('session read unread'),
        credentialUse: unavailable('session credential use'),
        credentialCleanup: unavailable('session credential cleanup'),
        repoUse: unavailable('session repo use'),
      }
  router.register(Methods.session.ensure, session.ensure)
  router.register(Methods.session.stop, session.stop)
  router.register(Methods.session.status, session.status)
  router.register(Methods.session.eventsAvailable, session.eventsAvailable)
  router.register(Methods.session.messages, session.messages)
  router.register(Methods.session.messagesStream, session.messagesStream)
  router.register(Methods.session.interrupt, session.interrupt)
  router.register(Methods.session.close, session.close)
  router.register(Methods.session.abandon, session.abandon)
  router.register(Methods.session.requestReset, session.requestReset)
  router.register(Methods.session.gitStatus, session.gitStatus)
  router.register(Methods.session.contextUsage, session.contextUsage)
  router.register(Methods.session.runtimeInfo, session.runtimeInfo)
  router.register(Methods.session.readUnread, session.readUnread)
  router.register(Methods.session.credentialUse, session.credentialUse)
  router.register(Methods.session.credentialCleanup, session.credentialCleanup)
  router.register(Methods.session.repoUse, session.repoUse)

  const pullRequest = options.pullRequestOperations
    ? createPullRequestExecutionHandlers(options.pullRequestOperations)
    : {
        view: unavailable('pull request view'),
        status: unavailable('pull request status'),
        merge: unavailable('pull request merge'),
        close: unavailable('pull request close'),
        update: unavailable('pull request update'),
        create: unavailable('pull request create'),
        list: unavailable('pull request list'),
      }
  router.register(Methods.pullRequest.view, pullRequest.view)
  router.register(Methods.pullRequest.status, pullRequest.status)
  router.register(Methods.pullRequest.merge, pullRequest.merge)
  router.register(Methods.pullRequest.close, pullRequest.close)
  router.register(Methods.pullRequest.update, pullRequest.update)
  router.register(Methods.pullRequest.create, pullRequest.create)
  router.register(Methods.pullRequest.list, pullRequest.list)

  const heavy = createHeavyHandlers(
    options.heavyOperations ??
      createHeavyOperations({ heavyRoot: () => getResourceGuard().heavyRootPath }),
  )
  router.register(Methods.heavy.start, heavy.start)
  router.register(Methods.heavy.list, heavy.list)
  router.register(Methods.heavy.stop, heavy.stop)

  router.register(Methods.agent.modelOptions, handleAgentModelOptions)
  router.register(Methods.codebuddy.authStart, handleCodeBuddyAuthStart)
  router.register(Methods.codebuddy.authStatus, handleCodeBuddyAuthStatus)
  router.register(Methods.codebuddy.authCancel, handleCodeBuddyAuthCancel)
  router.register(Methods.codebuddy.authLogout, handleCodeBuddyAuthLogout)
  router.register(Methods.antigravity.authStart, handleAntigravityAuthStart)
  router.register(Methods.antigravity.authSubmitCode, handleAntigravityAuthSubmitCode)
  router.register(Methods.antigravity.authCancel, handleAntigravityAuthCancel)
  router.register(Methods.antigravity.authLogout, handleAntigravityAuthLogout)
  router.register(Methods.dependency.install, handleDependencyInstall)
  router.register(Methods.runtime.install, handleRuntimeInstall)
  router.register(Methods.runtime.resource, handleDaemonResource)
  router.register(Methods.runtime.runtimeInfo, handleRuntimeInfo)
  router.register(Methods.runtime.credential, handleRuntimeCredential)
  router.register(Methods.runtime.probe, handleRuntimeProbe)
  router.register(Methods.runtime.usage, handleUsageGenerate)
  router.register(Methods.runtime.providerSelfTest, handleProviderSelfTest)
  router.register(
    Methods.runtime.performanceSummary,
    createPerformanceSummaryHandler(options.performance),
  )
  router.register(
    Methods.runtime.performanceList,
    createPerformanceListHandler(options.performance),
  )
  router.register(Methods.usage.ccusageStatus, handleCcusageStatus)
  router.register(Methods.usage.ccusageInstall, handleCcusageInstall)

  router.register(Methods.runtimeWorker.attach, handleRuntimeWorkerAttach)
  router.register(Methods.runtimeWorker.bootstrap, handleRuntimeWorkerBootstrap)
  router.register(Methods.runtimeWorker.startupResult, handleRuntimeWorkerStartupResult)
  router.register(Methods.runtimeWorker.messageCommitted, handleRuntimeWorkerMessageCommitted)
  router.register(Methods.runtimeWorker.interruptUnsettled, handleRuntimeWorkerInterruptUnsettled)
  const workfile = options.workfileOperations
    ? createWorkfileHandlers(options.workfileOperations)
    : {
        validate: unavailable('workfile validation'),
        read: unavailable('workfile read'),
      }
  router.register(Methods.workfile.validate, workfile.validate)
  router.register(Methods.workfile.read, workfile.read)

  const gitea = createGiteaHandlers()
  router.register(Methods.gitea.configure, gitea.configure)
  router.register(Methods.gitea.status, gitea.status)
  router.register(Methods.gitea.clear, gitea.clear)

  const gitKey = createGitKeyHandlers()
  router.register(Methods.gitKey.status, gitKey.status)
  router.register(Methods.gitKey.generate, gitKey.generate)
  return router
}
