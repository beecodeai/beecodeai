import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'

const sessionId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^/\\]+$/, 'sessionId must be one canonical path segment')
const paramsSchema = z.object({ sessionId: sessionId, url: z.url() }).strict()

export interface PullRequestExecutionOperations {
  view(sessionId: string, url: string): Promise<unknown>
  merge(sessionId: string, url: string): Promise<unknown>
}

export function createPullRequestExecutionHandlers(operations: PullRequestExecutionOperations): {
  view: RpcHandler
  merge: RpcHandler
} {
  return {
    view: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/view', paramsSchema, raw)
      return operations.view(params.sessionId, params.url)
    },
    merge: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/merge', paramsSchema, raw)
      return operations.merge(params.sessionId, params.url)
    },
  }
}
