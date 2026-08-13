import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'
import {
  AgentSelfTestResponseSchema,
  ProviderSelfTestResponseSchema,
} from '../schemas/wire-outbound/runtime-self-test'

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim().length > 0)
const providerParams = z.object({ session_id: id, provider_id: id }).strict()
const agentParams = z.object({ session_id: id, agent_id: id }).strict()

export interface RuntimeSelfTestOperations {
  providerSelfTest(sessionId: string, providerId: string): Promise<unknown>
  agentSelfTest(sessionId: string, agentId: string): Promise<unknown>
}

export function createRuntimeSelfTestHandlers(operations: RuntimeSelfTestOperations): {
  provider: RpcHandler
  agent: RpcHandler
} {
  return {
    provider: async (_ctx, raw) => {
      const params = parseInbound('daemon/runtime/provider-self-test', providerParams, raw)
      return ProviderSelfTestResponseSchema.parse(
        await operations.providerSelfTest(params.session_id, params.provider_id),
      )
    },
    agent: async (_ctx, raw) => {
      const params = parseInbound('daemon/runtime/agent-self-test', agentParams, raw)
      return AgentSelfTestResponseSchema.parse(
        await operations.agentSelfTest(params.session_id, params.agent_id),
      )
    },
  }
}
