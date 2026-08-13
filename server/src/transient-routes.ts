import { z } from 'zod'
import {
  assertComputer,
  getRow,
  objectNotFound,
  parse,
  type Register,
  sql,
  strict,
} from './business-shared.js'
import { DaemonClientError } from './daemon-client.js'
import { RpcError, type RpcHandler } from './rpc.js'
import {
  agentSelfTestResponse,
  contextUsageResponse,
  gitStatusResponse,
  interruptResponse,
  providerSelfTestResponse,
  resourceResponse,
  runtimeInfoResponse,
  runtimeModelsResponse,
  usageResponse,
} from './transient-schemas.js'

type Target = { endpoint: string; computerId: string }
function computerTarget(ctx: Parameters<RpcHandler>[0], computerId: string): Target {
  const row = assertComputer(sql(ctx), computerId)
  if (!row.daemon_endpoint)
    throw new RpcError('ComputerOffline', 'Computer is offline', { computer_id: computerId })
  return { endpoint: String(row.daemon_endpoint), computerId }
}
function sessionTarget(ctx: Parameters<RpcHandler>[0], sessionId: string): Target {
  const row = sql(ctx)
    .prepare(
      `SELECT s.computer_id,c.daemon_endpoint,c.deleted_at FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.id=?`,
    )
    .get(sessionId) as
    | { computer_id: string; daemon_endpoint: string | null; deleted_at: number | null }
    | undefined
  if (!row) throw new RpcError('SessionNotFound', 'Session not found', { session_id: sessionId })
  if (row.deleted_at !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computer_id: row.computer_id })
  if (!row.daemon_endpoint)
    throw new RpcError('ComputerOffline', 'Computer is offline', { computer_id: row.computer_id })
  return { endpoint: row.daemon_endpoint, computerId: row.computer_id }
}
async function call<T>(
  ctx: Parameters<RpcHandler>[0],
  target: Target,
  action: string,
  body: unknown,
  schema: z.ZodType<T>,
) {
  try {
    return await ctx.deps.daemonClient.transient(
      target.endpoint,
      action,
      body,
      schema,
      ctx.requestId,
    )
  } catch (error) {
    if (error instanceof DaemonClientError) {
      if (error.code === 'ComputerOffline')
        throw new RpcError('ComputerOffline', error.message, error.data)
      if (error.code === 'InvalidDaemonResponse')
        throw new RpcError('InvalidDaemonResponse', error.message, error.data)
      if (error.code === 'DaemonRpcError') {
        const data = error.data as { code?: string; data?: unknown } | undefined
        const known = data?.code
        if (
          known &&
          ['InvalidParams', 'SessionNotFound', 'ObjectNotFound', 'PermissionDenied'].includes(known)
        )
          throw new RpcError(
            known as 'InvalidParams' | 'SessionNotFound' | 'ObjectNotFound' | 'PermissionDenied',
            error.message,
            data?.data,
          )
        throw new RpcError('InvalidDaemonResponse', 'Daemon returned an unknown error code')
      }
      throw new RpcError('OutcomeUnknown', 'Daemon operation outcome is unknown')
    }
    throw error
  }
}
const computerStatus: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ computer_id: z.string().min(1) }), raw)
  const target = computerTarget(ctx, p.computer_id)
  return call(
    ctx,
    target,
    'computer/health',
    { computer_id: p.computer_id },
    z.object({ ok: z.literal(true), computer_id: z.literal(p.computer_id) }).strict(),
  )
}
const computerResource: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ computer_id: z.string().min(1) }), raw)
  return call(
    ctx,
    computerTarget(ctx, p.computer_id),
    'runtime/resource',
    { computer_id: p.computer_id },
    resourceResponse,
  )
}
const computerRuntimeInfo: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ computer_id: z.string().min(1) }), raw)
  return call(
    ctx,
    computerTarget(ctx, p.computer_id),
    'runtime/runtime-info',
    { computer_id: p.computer_id },
    runtimeInfoResponse,
  )
}
function sessionRoute(action: string, schema: z.ZodType): RpcHandler {
  return async (ctx, raw) => {
    const p = parse(strict({ session_id: z.string().min(1) }), raw)
    return call(ctx, sessionTarget(ctx, p.session_id), action, { session_id: p.session_id }, schema)
  }
}
const runtimeModels: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ computer_id: z.string().min(1) }), raw)
  return call(
    ctx,
    computerTarget(ctx, p.computer_id),
    'runtime/models',
    { computer_id: p.computer_id },
    runtimeModelsResponse,
  )
}
const usage: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      computer_id: z.string().min(1),
      days: z.union([z.literal(7), z.literal(14), z.literal(30)]),
    }),
    raw,
  )
  return call(
    ctx,
    computerTarget(ctx, p.computer_id),
    'runtime/usage',
    { days: p.days },
    usageResponse,
  )
}
const providerSelfTest: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ provider_id: z.string().min(1), computer_id: z.string().min(1) }), raw)
  if (!getRow(sql(ctx), 'model_providers', p.provider_id))
    objectNotFound('model_provider', p.provider_id)
  return call(
    ctx,
    computerTarget(ctx, p.computer_id),
    'runtime/provider-self-test',
    { provider_id: p.provider_id },
    providerSelfTestResponse,
  )
}
const agentSelfTest: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ agent_id: z.string().min(1) }), raw)
  const agent = getRow(sql(ctx), 'agents', p.agent_id)
  if (!agent) objectNotFound('agent', p.agent_id)
  return call(
    ctx,
    computerTarget(ctx, String(agent.computer_id)),
    'runtime/agent-self-test',
    { agent_id: p.agent_id },
    agentSelfTestResponse,
  )
}
export function registerTransientRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'computer/status': computerStatus,
    'computer/resource': computerResource,
    'computer/runtime-info': computerRuntimeInfo,
    'session/interrupt': sessionRoute('session/interrupt', interruptResponse),
    'session/git-status': sessionRoute('session/git-status', gitStatusResponse),
    'session/context-usage': sessionRoute('session/context-usage', contextUsageResponse),
    'runtime/models': runtimeModels,
    'usage/generate': usage,
    'provider/self-test': providerSelfTest,
    'agent/self-test': agentSelfTest,
  }))
    register(method, handler)
}
