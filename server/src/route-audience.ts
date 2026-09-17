import { SERVER_METHODS } from './methods.js'

export type RouteAudience = 'public' | 'enrollment' | 'human' | 'computer' | 'human-or-agent'

const PUBLIC = new Set<string>([
  'server/health',
  'auth/bootstrap',
  'auth/login',
  'auth/completeInvite',
  'auth/completePasswordReset',
  'auth/logout',
])
const ENROLLMENT = new Set<string>(['daemon/computer/enroll'])
const COMPUTER = new Set<string>([
  'daemon/computer/register',
  'daemon/computer/heartbeat',
  'daemon/credential/materialize',
  'daemon/executionContext/get',
  'daemon/hostSync',
  'daemon/provider/materialize',
  'daemon/session/binding/get',
  'daemon/session/taskEventsCatchUp',
])
const HUMAN_OR_AGENT = new Set<string>([
  'agent/create',
  'agent/get',
  'agent/list',
  'agent/update',
  'attachment/deleteTemporaryContent',
  'attachment/get',
  'collection/create',
  'collection/get',
  'collection/list',
  'collection/update',
  'comment/create',
  'comment/list',
  'credential/copy',
  'credential/create',
  'credential/get',
  'credential/list',
  'credential/update',
  'memory/add',
  'memory/edit',
  'memory/forget',
  'memory/list',
  'memory/reinforce',
  'modelProvider/create',
  'modelProvider/get',
  'modelProvider/list',
  'modelProvider/update',
  'pullRequest/merge',
  'pullRequest/resolveLinks',
  'pullRequest/view',
  'repo/addAgent',
  'repo/addMember',
  'repo/create',
  'repo/get',
  'repo/list',
  'repo/removeAgent',
  'repo/removeMember',
  'repo/update',
  'session/abandon',
  'session/close',
  'session/contextUsage',
  'session/get',
  'session/gitStatus',
  'session/interrupt',
  'session/list',
  'session/messages',
  'task/changeRepo',
  'task/close',
  'task/create',
  'task/get',
  'task/getEvents',
  'task/link',
  'task/list',
  'task/markReadThrough',
  'task/reopen',
  'task/search',
  'task/setAutoFollowUp',
  'task/trigger',
  'task/update',
  'task/updateAgents',
  'workfile/create',
])

const routeAudience = new Map<string, RouteAudience>()
for (const method of SERVER_METHODS) routeAudience.set(method, 'human')
for (const method of ['acceptance/terminateWorker', 'acceptance/terminateDaemon'])
  routeAudience.set(method, 'human')
for (const method of PUBLIC) routeAudience.set(method, 'public')
for (const method of ENROLLMENT) routeAudience.set(method, 'enrollment')
for (const method of COMPUTER) routeAudience.set(method, 'computer')
for (const method of HUMAN_OR_AGENT) routeAudience.set(method, 'human-or-agent')

export function audienceForServerMethod(method: string): RouteAudience {
  const audience = routeAudience.get(method)
  if (!audience) throw new Error(`UnclassifiedServerMethod:${method}`)
  return audience
}

export function serverAudienceEntries(): ReadonlyArray<readonly [string, RouteAudience]> {
  return [...routeAudience.entries()].sort(([left], [right]) => left.localeCompare(right))
}
