import type { ComputerConfigRead } from './computer/config'
import { type AcceptanceOperations, createAcceptanceHandlers } from './handlers/acceptance'
import { createComputerHealthHandler } from './handlers/computer'
import { handleDaemonResource } from './handlers/daemon-resource'
import { createHeavyHandlers, type HeavyOperations } from './handlers/heavy'
import {
  createPullRequestExecutionHandlers,
  type PullRequestExecutionOperations,
} from './handlers/pull-request-execution'
import { handleRuntimeInfo, handleRuntimeListModels } from './handlers/runtime'
import {
  handleRuntimeWorkerAttach,
  handleRuntimeWorkerBootstrap,
  handleRuntimeWorkerMessageCommitted,
  handleRuntimeWorkerStartupResult,
} from './handlers/runtime-worker'
import { handleUsageGenerate } from './handlers/usage'
import { createWorkfileHandlers, type WorkfileOperations } from './handlers/workfile'
import { Methods } from './protocol'
import { getResourceGuard } from './resources/resource-guard-singleton'
import { Router } from './router'
import { RpcError, type RpcHandler } from './rpc'
import { createHeavyOperations } from './services/heavy-operations'
import { createDaemonSessionHandlers } from './session-manager/session-handlers'
import type { SessionManager } from './session-manager/session-manager'

export interface RouterSetupOptions {
  buildId?: string
  instanceId?: string
  getComputerConfig?: () => ComputerConfigRead
  acceptanceOperations?: AcceptanceOperations
  sessionManager?: SessionManager
  heavyOperations?: HeavyOperations
  pullRequestOperations?: PullRequestExecutionOperations
  workfileOperations?: WorkfileOperations
}

const unavailable =
  (name: string): RpcHandler =>
  async () => {
    throw new RpcError('SessionUnavailable', `${name} is unavailable`)
  }

export function createRouter(options: RouterSetupOptions = {}): Router {
  const router = new Router()
  router.register(
    Methods.daemon.computerHealth,
    createComputerHealthHandler(
      options.getComputerConfig ??
        (() => ({ valid: false, issues: ['computer control is not configured'] })),
      options.instanceId ?? 'unconfigured-instance',
      options.buildId,
    ),
  )

  const acceptance = options.acceptanceOperations
    ? createAcceptanceHandlers(options.acceptanceOperations)
    : {
        terminateWorker: unavailable('acceptance Worker termination'),
        terminateSelf: unavailable('acceptance Daemon termination'),
      }
  router.register(Methods.acceptance.terminateWorker, acceptance.terminateWorker)
  router.register(Methods.acceptance.terminateSelf, acceptance.terminateSelf)

  const session = options.sessionManager
    ? createDaemonSessionHandlers(options.sessionManager)
    : {
        ensure: unavailable('session ensure'),
        stop: unavailable('session stop'),
        status: unavailable('session status'),
        eventsAvailable: unavailable('session event catch-up'),
        messages: unavailable('session messages'),
        messagesStream: unavailable('session message stream'),
        taskCleanup: unavailable('task cleanup'),
        interrupt: unavailable('session interrupt'),
        close: unavailable('session close'),
        abandon: unavailable('session abandon'),
        gitStatus: unavailable('session git status'),
        contextUsage: unavailable('session context usage'),
      }
  router.register(Methods.session.ensure, session.ensure)
  router.register(Methods.session.stop, session.stop)
  router.register(Methods.session.status, session.status)
  router.register(Methods.session.eventsAvailable, session.eventsAvailable)
  router.register(Methods.session.messages, session.messages)
  router.register(Methods.session.messagesStream, session.messagesStream)
  router.register(Methods.task.cleanup, session.taskCleanup)
  router.register(Methods.session.interrupt, session.interrupt)
  router.register(Methods.session.close, session.close)
  router.register(Methods.session.abandon, session.abandon)
  router.register(Methods.session.gitStatus, session.gitStatus)
  router.register(Methods.session.contextUsage, session.contextUsage)

  const pullRequest = options.pullRequestOperations
    ? createPullRequestExecutionHandlers(options.pullRequestOperations)
    : {
        view: unavailable('pull request view'),
        merge: unavailable('pull request merge'),
      }
  router.register(Methods.pullRequest.view, pullRequest.view)
  router.register(Methods.pullRequest.merge, pullRequest.merge)

  const heavy = createHeavyHandlers(
    options.heavyOperations ??
      createHeavyOperations({ heavyRoot: () => getResourceGuard().heavyRootPath }),
  )
  router.register(Methods.heavy.start, heavy.start)
  router.register(Methods.heavy.list, heavy.list)
  router.register(Methods.heavy.stop, heavy.stop)

  router.register(Methods.runtime.models, handleRuntimeListModels)
  router.register(Methods.runtime.resource, handleDaemonResource)
  router.register(Methods.runtime.runtimeInfo, handleRuntimeInfo)
  router.register(Methods.runtime.usage, handleUsageGenerate)

  router.register(Methods.runtimeWorker.attach, handleRuntimeWorkerAttach)
  router.register(Methods.runtimeWorker.bootstrap, handleRuntimeWorkerBootstrap)
  router.register(Methods.runtimeWorker.startupResult, handleRuntimeWorkerStartupResult)
  router.register(Methods.runtimeWorker.messageCommitted, handleRuntimeWorkerMessageCommitted)
  const workfile = options.workfileOperations
    ? createWorkfileHandlers(options.workfileOperations)
    : {
        validate: unavailable('workfile validation'),
        read: unavailable('workfile read'),
      }
  router.register(Methods.workfile.validate, workfile.validate)
  router.register(Methods.workfile.read, workfile.read)
  return router
}
