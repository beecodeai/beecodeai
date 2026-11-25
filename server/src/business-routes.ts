import { registerAcceptanceFaultRoutes } from './acceptance-fault-routes.js'
import { registerAgentRoutes } from './agent-routes.js'
import { registerAttachmentRoutes } from './attachment-routes.js'
import { registerAuditRoutes } from './audit-routes.js'
import { registerBootstrapRoutes } from './bootstrap-routes.js'
import { registerCommentRoutes } from './comment-routes.js'
import { registerComputerRoutes } from './computer-routes.js'
import { registerCredentialRoutes } from './credential-routes.js'
import { registerDaemonContextRoutes } from './daemon-context-routes.js'
import { registerDaemonStatusRoutes } from './daemon-status-routes.js'
import { registerFileRoutes } from './file-routes.js'
import { registerGiteaRoutes } from './gitea-routes.js'
import { registerHumanAuthRoutes } from './human-auth-routes.js'
import { registerMemoryRoutes } from './memory-routes.js'
import { registerOidcRoutes } from './oidc/oidc-routes.js'
import { registerProgramTokenRoutes } from './program-token-routes.js'
import { registerProviderRoutes } from './provider-routes.js'
import { registerPullRequestRoutes } from './pull-request-routes.js'
import { registerRepoRoutes } from './repo-routes.js'
import type { RpcHandler } from './rpc.js'
import { registerSearchRoutes } from './search/search-routes.js'
import { registerServerConfigRoutes } from './server-config-routes.js'
import { registerServerSettingsRoutes } from './server-settings-routes.js'
import { registerSessionRoutes } from './session-routes.js'
import { registerTaskBriefingRoutes } from './task-briefing-routes.js'
import { registerTaskCleanupRoutes } from './task-cleanup-routes.js'
import { registerTaskRoutes } from './task-routes.js'
import { registerTeamRoutes } from './team-routes.js'
import { registerTransientRoutes } from './transient-routes.js'
import { registerWorkfileRoutes } from './workfile-routes.js'
import { registerWorkflowRoutes } from './workflow-routes.js'
export function registerBusinessRoutes(register: (method: string, handler: RpcHandler) => void) {
  for (const add of [
    registerAuditRoutes,
    registerBootstrapRoutes,
    registerComputerRoutes,
    registerHumanAuthRoutes,
    registerFileRoutes,
    registerGiteaRoutes,
    registerDaemonContextRoutes,
    registerDaemonStatusRoutes,
    registerAgentRoutes,
    registerRepoRoutes,
    registerTeamRoutes,
    registerSearchRoutes,
    registerServerConfigRoutes,
    registerServerSettingsRoutes,
    registerTaskRoutes,
    registerTaskBriefingRoutes,
    registerTaskCleanupRoutes,
    registerSessionRoutes,
    registerCredentialRoutes,
    registerProgramTokenRoutes,
    registerProviderRoutes,
    registerMemoryRoutes,
    registerOidcRoutes,
    registerWorkflowRoutes,
    registerCommentRoutes,
    registerAttachmentRoutes,
    registerTransientRoutes,
    registerPullRequestRoutes,
    registerWorkfileRoutes,
  ])
    add(register)
  if (process.env.BEECODEAI_SERVER_ENV === 'acceptance') registerAcceptanceFaultRoutes(register)
}
