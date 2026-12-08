import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'
import {
  CreatedPullRequestSchema,
  PullRequestListResultSchema,
  PullRequestMergeResultSchema,
  PullRequestSnapshotSchema,
  PullRequestStatusSchema,
} from '../schemas/wire-outbound/pull-request'
import type { ResolvedPullRequestUrl } from '../services/pull-request-adapter-types'
import type {
  PullRequestListInput,
  PullRequestUpdateInput,
} from '../services/pull-request-adapters'
import type { PullRequestCreateRequest } from '../services/pull-request-execution'

const sessionId = z.number().int().positive().safe()
const pullRequestRef = z.object({
  platform: z.enum(['github', 'gitlab', 'gitee', 'gitea']),
  host: z.string().min(1),
  repositoryPath: z.string().min(1),
  number: z.number().int().positive(),
  canonicalUrl: z.url(),
})

const paramsSchema = z.object({ sessionId: sessionId.optional(), ref: pullRequestRef })
const createTargetSchema = z.object({
  host: z.string().trim().min(1).max(300),
  repositoryPath: z.string().trim().min(1).max(500),
})

const createParamsSchema = z
  .object({
    sessionId,
    title: z.string().trim().min(1).max(2_000),
    body: z.string().max(200_000).optional(),
    base: z.string().trim().min(1).max(300).optional(),
    head: z.string().trim().min(1).max(300).optional(),
    draft: z.boolean(),
    target: createTargetSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.target === undefined) return
    if (value.head === undefined)
      ctx.addIssue({ code: 'custom', path: ['head'], message: '显式目标需要 head' })
    if (value.base === undefined)
      ctx.addIssue({ code: 'custom', path: ['base'], message: '显式目标需要 base' })
  })

const updateParamsSchema = z
  .object({
    sessionId: sessionId.optional(),
    ref: pullRequestRef,
    title: z.string().trim().min(1).max(2_000).optional(),
    body: z.string().max(200_000).optional(),
  })
  .refine((value) => value.title !== undefined || value.body !== undefined, {
    message: '至少指定标题或描述',
    path: ['title'],
  })

const listParamsSchema = z.object({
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

export interface PullRequestExecutionOperations {
  view(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  status(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  merge(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  close(sessionId: number, ref: ResolvedPullRequestUrl): Promise<unknown>
  update(
    sessionId: number,
    ref: ResolvedPullRequestUrl,
    input: PullRequestUpdateInput,
  ): Promise<unknown>
  create(sessionId: number, input: PullRequestCreateRequest): Promise<unknown>
  list(sessionId: number, input: PullRequestListInput): Promise<unknown>
  viewGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
  statusGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
  mergeGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
  closeGlobal(ref: ResolvedPullRequestUrl): Promise<unknown>
  updateGlobal(ref: ResolvedPullRequestUrl, input: PullRequestUpdateInput): Promise<unknown>
}

export function createPullRequestExecutionHandlers(operations: PullRequestExecutionOperations): {
  view: RpcHandler
  status: RpcHandler
  merge: RpcHandler
  close: RpcHandler
  update: RpcHandler
  create: RpcHandler
  list: RpcHandler
} {
  return {
    view: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/view', paramsSchema, raw)
      if (params.sessionId !== undefined)
        return PullRequestSnapshotSchema.parse(await operations.view(params.sessionId, params.ref))
      return PullRequestSnapshotSchema.parse(await operations.viewGlobal(params.ref))
    },
    status: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/status', paramsSchema, raw)
      if (params.sessionId !== undefined)
        return PullRequestStatusSchema.parse(await operations.status(params.sessionId, params.ref))
      return PullRequestStatusSchema.parse(await operations.statusGlobal(params.ref))
    },
    merge: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/merge', paramsSchema, raw)
      if (params.sessionId !== undefined)
        return PullRequestMergeResultSchema.parse(
          await operations.merge(params.sessionId, params.ref),
        )
      return PullRequestMergeResultSchema.parse(await operations.mergeGlobal(params.ref))
    },
    close: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/close', paramsSchema, raw)
      if (params.sessionId !== undefined)
        return PullRequestSnapshotSchema.parse(await operations.close(params.sessionId, params.ref))
      return PullRequestSnapshotSchema.parse(await operations.closeGlobal(params.ref))
    },
    update: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/update', updateParamsSchema, raw)
      const input: PullRequestUpdateInput = {
        ...(params.title === undefined ? {} : { title: params.title }),
        ...(params.body === undefined ? {} : { body: params.body }),
      }
      if (params.sessionId !== undefined)
        return PullRequestSnapshotSchema.parse(
          await operations.update(params.sessionId, params.ref, input),
        )
      return PullRequestSnapshotSchema.parse(await operations.updateGlobal(params.ref, input))
    },
    create: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/create', createParamsSchema, raw)
      return CreatedPullRequestSchema.parse(
        await operations.create(params.sessionId, {
          title: params.title,
          ...(params.body === undefined ? {} : { body: params.body }),
          ...(params.base === undefined ? {} : { base: params.base }),
          ...(params.head === undefined ? {} : { head: params.head }),
          draft: params.draft,
          ...(params.target === undefined ? {} : { target: params.target }),
        }),
      )
    },
    list: async (_ctx, raw) => {
      const params = parseInbound('daemon/pullRequest/list', listParamsSchema, raw)
      return PullRequestListResultSchema.parse(
        await operations.list(params.sessionId, {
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
        }),
      )
    },
  }
}
