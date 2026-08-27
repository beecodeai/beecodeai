import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'

const sessionId = z.number().int().positive().safe()
const paramsSchema = z.object({ sessionId: sessionId.optional(), url: z.url() }).strict()

export interface PullRequestExecutionOperations {
  view(sessionId: number, url: string): Promise<unknown>
  merge(sessionId: number, url: string): Promise<unknown>
  viewGlobal?(url: string): Promise<unknown>
  mergeGlobal?(url: string): Promise<unknown>
}

export function createPullRequestExecutionHandlers(operations: PullRequestExecutionOperations): {
  view: RpcHandler
  merge: RpcHandler
} {
  return {
    view: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/view', paramsSchema, raw)
      if (params.sessionId !== undefined) return operations.view(params.sessionId, params.url)
      if (!operations.viewGlobal) throw new Error('Global PR view is unavailable')
      return operations.viewGlobal(params.url)
    },
    merge: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/merge', paramsSchema, raw)
      if (params.sessionId !== undefined) return operations.merge(params.sessionId, params.url)
      if (!operations.mergeGlobal) throw new Error('Global PR merge is unavailable')
      return operations.mergeGlobal(params.url)
    },
  }
}
