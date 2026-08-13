import type { ComputerConfigRead } from './computer/config'
import { createComputerHealthHandler } from './handlers/computer'
import { handleDaemonResource } from './handlers/daemon-resource'
import { createHeavyHandlers, type HeavyOperations } from './handlers/heavy'
import {
  createPullRequestExecutionHandlers,
  type PullRequestExecutionOperations,
} from './handlers/pull-request-execution'
import { handleRuntimeInfo, handleRuntimeListModels } from './handlers/runtime'
import {
  createRuntimeSelfTestHandlers,
  type RuntimeSelfTestOperations,
} from './handlers/runtime-self-test'
import {
  handleRuntimeWorkerAttach,
  handleRuntimeWorkerBootstrap,
  handleRuntimeWorkerMessageCommitted,
  handleRuntimeWorkerStartupResult,
} from './handlers/runtime-worker'
import { handleUsageGenerate } from './handlers/usage'
import { Methods } from './protocol'
import { getResourceGuard } from './resources/resource-guard-singleton'
import { Router } from './router'
import { RpcError, type RpcHandler } from './rpc'
import { createHeavyOperations } from './services/heavy-operations'
import { createRuntimeSelfTestOperations } from './services/runtime-self-test'
import { SessionServerClient } from './session-manager/server-client'
import { createDaemonSessionHandlers } from './session-manager/session-handlers'
import type { SessionManager } from './session-manager/session-manager'

export interface RouterSetupOptions {
  getComputerConfig?: () => ComputerConfigRead
  sessionManager?: SessionManager
  heavyOperations?: HeavyOperations
  runtimeSelfTestOperations?: RuntimeSelfTestOperations
  pullRequestOperations?: PullRequestExecutionOperations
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
    ),
  )

  const session = options.sessionManager
    ? createDaemonSessionHandlers(options.sessionManager)
    : {
        ensure: unavailable('session ensure'),
        stop: unavailable('session stop'),
        status: unavailable('session status'),
        eventsAvailable: unavailable('session event catch-up'),
        messages: unavailable('session messages'),
        messagesStream: unavailable('session message stream'),
        cleanup: unavailable('session cleanup'),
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
  router.register(Methods.session.messagesStream, unavailable('session message stream'))
  router.register(Methods.session.cleanup, session.cleanup)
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
  const selfTest = createRuntimeSelfTestHandlers(
    options.runtimeSelfTestOperations ??
      createRuntimeSelfTestOperations({
        server: () => {
          const config = options.getComputerConfig?.()
          if (!config?.valid) throw new Error('Computer configuration is unavailable')
          return new SessionServerClient({
            serverUrl: config.config.server_url,
            computerId: config.config.computer_id,
          })
        },
      }),
  )
  router.register(Methods.runtime.providerSelfTest, selfTest.provider)
  router.register(Methods.runtime.agentSelfTest, selfTest.agent)

  router.register(Methods.runtimeWorker.attach, handleRuntimeWorkerAttach)
  router.register(Methods.runtimeWorker.bootstrap, handleRuntimeWorkerBootstrap)
  router.register(Methods.runtimeWorker.startupResult, handleRuntimeWorkerStartupResult)
  router.register(Methods.runtimeWorker.messageCommitted, handleRuntimeWorkerMessageCommitted)
  return router
}
