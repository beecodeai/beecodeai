import { registerAgentRoutes } from './agent-routes.js'
import { registerAttachmentRoutes } from './attachment-routes.js'
import { registerCollectionRoutes } from './collection-routes.js'
import { registerCommentRoutes } from './comment-routes.js'
import { registerComputerRoutes } from './computer-routes.js'
import { registerCredentialRoutes } from './credential-routes.js'
import { registerDaemonAttachmentRoutes } from './daemon-attachment-routes.js'
import { registerDaemonContextRoutes } from './daemon-context-routes.js'
import { registerDaemonStatusRoutes } from './daemon-status-routes.js'
import { registerMemoryRoutes } from './memory-routes.js'
import { registerProviderRoutes } from './provider-routes.js'
import { registerPullRequestRoutes } from './pull-request-routes.js'
import { registerRepoRoutes } from './repo-routes.js'
import type { RpcHandler } from './rpc.js'
import { registerSessionRoutes } from './session-routes.js'
import { registerTaskChangeRepoRoutes } from './task-change-repo-routes.js'
import { registerTaskRoutes } from './task-routes.js'
import { registerTransientRoutes } from './transient-routes.js'
import { registerWorkflowRoutes } from './workflow-routes.js'
export function registerBusinessRoutes(register: (method: string, handler: RpcHandler) => void) {
  for (const add of [
    registerComputerRoutes,
    registerDaemonContextRoutes,
    registerDaemonAttachmentRoutes,
    registerDaemonStatusRoutes,
    registerAgentRoutes,
    registerRepoRoutes,
    registerTaskRoutes,
    registerTaskChangeRepoRoutes,
    registerSessionRoutes,
    registerCredentialRoutes,
    registerProviderRoutes,
    registerCollectionRoutes,
    registerMemoryRoutes,
    registerWorkflowRoutes,
    registerCommentRoutes,
    registerAttachmentRoutes,
    registerTransientRoutes,
    registerPullRequestRoutes,
  ])
    add(register)
}
