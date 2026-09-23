import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'
import type { ResolvedPullRequestUrl } from '../services/pull-request-adapter-types'
import type { PullRequestListInput } from '../services/pull-request-adapters'
import type { PullRequestCreateRequest } from '../services/pull-request-execution'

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
const createParamsSchema = z
  .object({
    sessionId,
    title: z.string().trim().min(1).max(2_000),
    body: z.string().max(200_000).optional(),
    base: z.string().trim().min(1).max(300).optional(),
    head: z.string().trim().min(1).max(300).optional(),
    draft: z.boolean(),
  })
  .strict()
const listParamsSchema = z
  .object({
    sessionId,
    host: z.string().trim().min(1).max(300),
    repositoryPath: z.string().trim().min(1).max(500),
    state: z.enum(['open', 'closed', 'merged', 'all']),
    author: z.string().trim().min(1).max(300).optional(),
    base: z.string().trim().min(1).max(300).optional(),
    labels: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
    createdAfter: z.string().trim().min(1).max(100).optional(),
    createdBefore: z.string().trim().min(1).max(100).optional(),
    updatedAfter: z.string().trim().min(1).max(100).optional(),
    updatedBefore: z.string().trim().min(1).max(100).optional(),
    limit: z.number().int().min(1).max(100),
  })
  .strict()

export interface PullRequestExecutionOperations {
  view(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  status(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  merge(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  create(sessionId: number, input: PullRequestCreateRequest): Promise<unknown>
  list(sessionId: number, input: PullRequestListInput): Promise<unknown>
  viewGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
  statusGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
  mergeGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
}

export function createPullRequestExecutionHandlers(operations: PullRequestExecutionOperations): {
  view: RpcHandler
  status: RpcHandler
  merge: RpcHandler
  create: RpcHandler
  list: RpcHandler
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
    create: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/create', createParamsSchema, raw)
      return operations.create(params.sessionId, {
        title: params.title,
        ...(params.body === undefined ? {} : { body: params.body }),
        ...(params.base === undefined ? {} : { base: params.base }),
        ...(params.head === undefined ? {} : { head: params.head }),
        draft: params.draft,
      })
    },
    list: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/list', listParamsSchema, raw)
      return operations.list(params.sessionId, {
        host: params.host,
        repositoryPath: params.repositoryPath,
        state: params.state,
        ...(params.author === undefined ? {} : { author: params.author }),
        ...(params.base === undefined ? {} : { base: params.base }),
        ...(params.labels === undefined ? {} : { labels: params.labels }),
        ...(params.createdAfter === undefined ? {} : { createdAfter: params.createdAfter }),
        ...(params.createdBefore === undefined ? {} : { createdBefore: params.createdBefore }),
        ...(params.updatedAfter === undefined ? {} : { updatedAfter: params.updatedAfter }),
        ...(params.updatedBefore === undefined ? {} : { updatedBefore: params.updatedBefore }),
        limit: params.limit,
      })
    },
  }
}
