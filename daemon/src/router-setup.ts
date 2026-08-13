/**
 * Router 注册 — v4.2：统一 Session API
 *
 * v4.1 → v4.2 变化：
 *  - query 模块删除，功能合并到 session 模块
 *  - taskSession 模块删除，功能合并到 session 模块
 *  - session 模块提供统一的 Session 生命周期管理
 *  - 删除 callback response handler，SDK 配置 bypassPermissions
 *
 * v4.3 扩展：
 *  - 添加 session/interrupt 和 session/close 支持前端会话控制
 */

import type { ComputerConfigRead } from './computer/config'
import {
  handleAgentCreate,
  handleAgentDelete,
  handleAgentGet,
  handleAgentList,
  handleAgentSelfTest,
  handleAgentTestMessageDelivery,
  handleAgentUpdate,
} from './handlers/agent'
import {
  handleCollectionCreate,
  handleCollectionDelete,
  handleCollectionGet,
  handleCollectionList,
  handleCollectionUpdate,
} from './handlers/collection'
import { handleCommentCreate, handleCommentList } from './handlers/comment'
import { createComputerHealthHandler } from './handlers/computer'
import {
  handleCredentialCreate,
  handleCredentialDelete,
  handleCredentialGet,
  handleCredentialList,
  handleCredentialUpdate,
} from './handlers/credential'
import { handleDaemonInfo } from './handlers/daemon'
import { handleDaemonResource } from './handlers/daemon-resource'
import { handlePing } from './handlers/heartbeat'
import { createHeavyHandlers, type HeavyOperations } from './handlers/heavy'
import {
  handleMemoryAdd,
  handleMemoryEdit,
  handleMemoryForget,
  handleMemoryList,
  handleMemoryPurge,
  handleMemoryReinforce,
  handleMemoryRestore,
} from './handlers/memory'
import {
  handleModelProviderCreate,
  handleModelProviderDelete,
  handleModelProviderGet,
  handleModelProviderList,
  handleModelProviderSelfTest,
  handleModelProviderUpdate,
} from './handlers/model-provider'
import { handlePullRequestMerge, handlePullRequestView } from './handlers/pull-request'
import {
  handleRepoCreate,
  handleRepoDelete,
  handleRepoGet,
  handleRepoList,
  handleRepoUpdate,
} from './handlers/repo'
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
import {
  handleSessionAbandon,
  handleSessionClose,
  handleSessionGet,
  handleSessionGetContextUsage,
  handleSessionGetMessages,
  handleSessionGitStatus,
  handleSessionInterrupt,
  handleSessionList,
} from './handlers/session'
import {
  handleTaskClose,
  handleTaskCopy,
  handleTaskCreate,
  handleTaskGet,
  handleTaskGetEvents,
  handleTaskLink,
  handleTaskList,
  handleTaskReopen,
  handleTaskTrigger,
  handleTaskUpdate,
  handleTaskUpdateAgents,
  handleTaskUpdateAutoFollowUp,
} from './handlers/task'
import { handleUsageGenerate } from './handlers/usage'
import { Methods } from './protocol'
import { getResourceGuard } from './resources/resource-guard-singleton'
import { Router } from './router'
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
}
export function createRouter(options: RouterSetupOptions = {}): Router {
  const router = new Router()

  // daemon
  router.register(Methods.daemon.ping, handlePing)
  router.register(Methods.daemon.info, handleDaemonInfo)
  router.register(
    Methods.daemon.computerHealth,
    createComputerHealthHandler(
      options.getComputerConfig ??
        (() => ({ valid: false, issues: ['computer control is not configured'] })),
    ),
  )

  if (options.sessionManager) {
    const sessionHandlers = createDaemonSessionHandlers(options.sessionManager)
    router.register(Methods.session.ensure, sessionHandlers.ensure)
    router.register(Methods.session.stop, sessionHandlers.stop)
    router.register(Methods.session.status, sessionHandlers.status)
    router.register(Methods.session.eventsAvailable, sessionHandlers.eventsAvailable)
    router.register(Methods.session.messages, sessionHandlers.messages)
    router.register(Methods.session.cleanup, sessionHandlers.cleanup)
    router.register(Methods.session.localInterrupt, sessionHandlers.interrupt)
    router.register(Methods.session.localClose, sessionHandlers.close)
    router.register(Methods.session.localAbandon, sessionHandlers.abandon)
    router.register(Methods.session.localGitStatus, sessionHandlers.gitStatus)
    router.register(Methods.session.localContextUsage, sessionHandlers.contextUsage)
  }

  // pull request
  router.register(Methods.pullRequest.view, handlePullRequestView)
  router.register(Methods.pullRequest.merge, handlePullRequestMerge)

  // model-provider CRUD
  router.register(Methods.modelProvider.list, handleModelProviderList)
  router.register(Methods.modelProvider.get, handleModelProviderGet)
  router.register(Methods.modelProvider.create, handleModelProviderCreate)
  router.register(Methods.modelProvider.update, handleModelProviderUpdate)
  router.register(Methods.modelProvider.delete, handleModelProviderDelete)
  router.register(Methods.modelProvider.selfTest, handleModelProviderSelfTest)

  // agent CRUD
  router.register(Methods.agent.list, handleAgentList)
  router.register(Methods.agent.get, handleAgentGet)
  router.register(Methods.agent.create, handleAgentCreate)
  router.register(Methods.agent.update, handleAgentUpdate)
  router.register(Methods.agent.delete, handleAgentDelete)
  router.register(Methods.agent.selfTest, handleAgentSelfTest)
  router.register(Methods.agent.testMessageDelivery, handleAgentTestMessageDelivery)

  // Agent Memory
  router.register(Methods.memory.list, handleMemoryList)
  router.register(Methods.memory.add, handleMemoryAdd)
  router.register(Methods.memory.reinforce, handleMemoryReinforce)
  router.register(Methods.memory.edit, handleMemoryEdit)
  router.register(Methods.memory.forget, handleMemoryForget)
  router.register(Methods.memory.restore, handleMemoryRestore)
  router.register(Methods.memory.purge, handleMemoryPurge)

  // repo CRUD
  router.register(Methods.repo.list, handleRepoList)
  router.register(Methods.repo.get, handleRepoGet)
  router.register(Methods.repo.create, handleRepoCreate)
  router.register(Methods.repo.update, handleRepoUpdate)
  router.register(Methods.repo.delete, handleRepoDelete)

  // task CRUD + operations
  router.register(Methods.task.list, handleTaskList)
  router.register(Methods.task.get, handleTaskGet)
  router.register(Methods.task.create, handleTaskCreate)
  router.register(Methods.task.update, handleTaskUpdate)
  router.register(Methods.task.updateAutoFollowUp, handleTaskUpdateAutoFollowUp)
  router.register(Methods.task.close, handleTaskClose)
  router.register(Methods.task.reopen, handleTaskReopen)
  router.register(Methods.task.updateAgents, handleTaskUpdateAgents)
  router.register(Methods.task.link, handleTaskLink)
  router.register(Methods.task.copy, handleTaskCopy)
  router.register(Methods.task.getEvents, handleTaskGetEvents)
  router.register(Methods.task.trigger, handleTaskTrigger)

  // comment
  router.register(Methods.comment.list, handleCommentList)
  router.register(Methods.comment.create, handleCommentCreate)

  // session — 查询 + 生命周期管理
  router.register(Methods.session.list, handleSessionList)
  router.register(Methods.session.get, handleSessionGet)
  router.register(Methods.session.getMessages, handleSessionGetMessages)
  router.register(Methods.session.interrupt, handleSessionInterrupt)
  router.register(Methods.session.close, handleSessionClose)
  router.register(Methods.session.abandon, handleSessionAbandon)
  router.register(Methods.session.getContextUsage, handleSessionGetContextUsage)
  router.register(Methods.session.gitStatus, handleSessionGitStatus)

  const heavyHandlers = createHeavyHandlers(
    options.heavyOperations ??
      createHeavyOperations({ heavyRoot: () => getResourceGuard().heavyRootPath }),
  )
  router.register(Methods.heavy.start, heavyHandlers.start)
  router.register(Methods.heavy.list, heavyHandlers.list)
  router.register(Methods.heavy.stop, heavyHandlers.stop)

  // runtime
  router.register(Methods.runtime.models, handleRuntimeListModels)
  router.register(Methods.runtime.resource, handleDaemonResource)
  router.register(Methods.runtime.runtimeInfo, handleRuntimeInfo)
  router.register(Methods.runtime.usage, handleUsageGenerate)
  const selfTestHandlers = createRuntimeSelfTestHandlers(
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
  router.register(Methods.runtime.providerSelfTest, selfTestHandlers.provider)
  router.register(Methods.runtime.agentSelfTest, selfTestHandlers.agent)

  // managed runtime Worker → Daemon callbacks
  router.register(Methods.runtimeWorker.attach, handleRuntimeWorkerAttach)
  router.register(Methods.runtimeWorker.bootstrap, handleRuntimeWorkerBootstrap)
  router.register(Methods.runtimeWorker.startupResult, handleRuntimeWorkerStartupResult)
  router.register(Methods.runtimeWorker.messageCommitted, handleRuntimeWorkerMessageCommitted)

  // collection CRUD
  router.register(Methods.collection.list, handleCollectionList)
  router.register(Methods.collection.get, handleCollectionGet)
  router.register(Methods.collection.create, handleCollectionCreate)
  router.register(Methods.collection.update, handleCollectionUpdate)
  router.register(Methods.collection.delete, handleCollectionDelete)

  // credential CRUD
  router.register(Methods.credential.list, handleCredentialList)
  router.register(Methods.credential.get, handleCredentialGet)
  router.register(Methods.credential.create, handleCredentialCreate)
  router.register(Methods.credential.update, handleCredentialUpdate)
  router.register(Methods.credential.delete, handleCredentialDelete)

  return router
}
