import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'
import type { ResolvedPullRequestUrl } from '../services/pull-request-adapter-types'

const sessionId = z.number().int().positive().safe()
const pullRequestRef = z
  .object({
    platform: z.enum(['github', 'gitlab', 'gitee', 'gitea']),
    host: z.string().min(1),
    repositoryPath: z.string().min(1),
    number: z.number().int().positive(),
    canonicalUrl: z.url(),
  })
  .strict()
const paramsSchema = z.object({ sessionId: sessionId.optional(), ref: pullRequestRef }).strict()

export interface PullRequestExecutionOperations {
  view(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  status(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  merge(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  viewGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
  statusGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
  mergeGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
}

export function createPullRequestExecutionHandlers(operations: PullRequestExecutionOperations): {
  view: RpcHandler
  status: RpcHandler
  merge: RpcHandler
} {
  return {
    view: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/view', paramsSchema, raw)
      if (params.sessionId !== undefined) return operations.view(params.sessionId, params.ref)
      return operations.viewGlobal(params.ref)
    },
    status: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/status', paramsSchema, raw)
      if (params.sessionId !== undefined) return operations.status(params.sessionId, params.ref)
      return operations.statusGlobal(params.ref)
    },
    merge: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/merge', paramsSchema, raw)
      if (params.sessionId !== undefined) return operations.merge(params.sessionId, params.ref)
      return operations.mergeGlobal(params.ref)
    },
  }
}
