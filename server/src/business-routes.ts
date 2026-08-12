import { registerAgentRoutes } from './agent-routes.js'
import { registerAttachmentRoutes } from './attachment-routes.js'
import { registerCollectionRoutes } from './collection-routes.js'
import { registerCommentRoutes } from './comment-routes.js'
import { registerComputerRoutes } from './computer-routes.js'
import { registerCredentialRoutes } from './credential-routes.js'
import { registerMemoryRoutes } from './memory-routes.js'
import { registerProviderRoutes } from './provider-routes.js'
import { registerRepoRoutes } from './repo-routes.js'
import type { RpcHandler } from './rpc.js'
import { registerSessionRoutes } from './session-routes.js'
import { registerTaskCopyRoutes } from './task-copy-routes.js'
import { registerTaskRoutes } from './task-routes.js'
import { registerWorkflowRoutes } from './workflow-routes.js'
export function registerBusinessRoutes(register: (method: string, handler: RpcHandler) => void) {
  for (const add of [
    registerComputerRoutes,
    registerAgentRoutes,
    registerRepoRoutes,
    registerTaskRoutes,
    registerSessionRoutes,
    registerCredentialRoutes,
    registerProviderRoutes,
    registerCollectionRoutes,
    registerMemoryRoutes,
    registerWorkflowRoutes,
    registerCommentRoutes,
    registerAttachmentRoutes,
    registerTaskCopyRoutes,
  ])
    add(register)
}
