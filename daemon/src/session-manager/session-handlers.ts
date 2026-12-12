import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'
import {
  EnsureSessionResponseSchema,
  EventsAvailableResponseSchema,
  GitStatusResponseSchema,
  InterruptSessionResponseSchema,
  SessionContextUsageResponseSchema,
  SessionCredentialUseResponseSchema,
  SessionMessagesResponseSchema,
  SessionRepoUseResponseSchema,
  SessionRuntimeInfoResponseSchema,
  SessionStatusResponseSchema,
  SessionUnreadResponseSchema,
  StopSessionResponseSchema,
} from '../schemas/wire-outbound/sessions'
import { REPO_TYPES } from '../utils/repo-type'
import type { SessionManager } from './session-manager'

const id = z.number().int().positive().safe()
const taskId = z.number().int().positive()
const ensureSchema = z.object({
  sessionId: id,
  taskId,
  agentId: id,
  // additive：服务端会话的 createdAt，用于判断本机断点是否属于这个会话；旧 Server 不下发即不知道。
  createdAt: z.number().int().positive().optional(),
})
const messagesSchema = z.object({
  sessionId: id,
  afterSeq: z.number().int().nonnegative().optional(),
  beforeSeq: z.number().int().positive().optional(),
  limit: z.number().int().positive().max(1_000).default(50),
})
const messagesStreamSchema = z.object({
  sessionId: id,
  afterSeq: z.number().int().nonnegative().default(0),
})
const localOperationSchema = z.object({ sessionId: id })
const credentialUseSchema = z.object({ sessionId: id, credentialId: id })
const credentialCleanupSchema = z.object({ taskId: id, credentialId: id })
const repoUseSchema = z.object({
  sessionId: id,
  repoId: id,
  name: z.string(),
  repoType: z.enum(REPO_TYPES),
  gitUrl: z.string().nullable(),
  branch: z.string().nullable(),
  localPath: z.string().nullable(),
  computerId: id.nullable(),
})
const eventsAvailableSchema = z.object({ sessionId: id })
const stopSchema = z.object({ sessionId: id, reason: z.string().min(1).max(256) })
const statusSchema = z
  .object({ sessionIds: z.array(id).max(1_000).optional() })

  .superRefine((value, ctx) => {
    if (value.sessionIds && new Set(value.sessionIds).size !== value.sessionIds.length)
      ctx.addIssue({ code: 'custom', path: ['sessionIds'], message: 'duplicate session ID' })
  })

export function createDaemonSessionHandlers(manager: SessionManager): {
  ensure: RpcHandler
  stop: RpcHandler
  status: RpcHandler
  eventsAvailable: RpcHandler
  messages: RpcHandler
  messagesStream: RpcHandler
  interrupt: RpcHandler
  close: RpcHandler
  abandon: RpcHandler
  requestReset: RpcHandler
  gitStatus: RpcHandler
  contextUsage: RpcHandler
  runtimeInfo: RpcHandler
  readUnread: RpcHandler
  credentialUse: RpcHandler
  credentialCleanup: RpcHandler
  repoUse: RpcHandler
} {
  return {
    ensure: async (_ctx, raw) =>
      EnsureSessionResponseSchema.parse(
        await manager.ensure(parseInbound('daemon/session/ensure', ensureSchema, raw)),
      ),
    stop: async (_ctx, raw) =>
      StopSessionResponseSchema.parse(
        await manager.stop(parseInbound('daemon/session/stop', stopSchema, raw)),
      ),
    messages: async (_ctx, raw) =>
      SessionMessagesResponseSchema.parse(
        await manager.messages(parseInbound('daemon/session/messages', messagesSchema, raw)),
      ),
    messagesStream: async (_ctx, raw) =>
      manager.openMessageStream(
        parseInbound('daemon/session/messagesStream', messagesStreamSchema, raw),
      ),
    interrupt: async (_ctx, raw) =>
      InterruptSessionResponseSchema.parse(
        await manager.interrupt(
          parseInbound('daemon/session/interrupt', localOperationSchema, raw).sessionId,
        ),
      ),
    close: async (_ctx, raw) =>
      StopSessionResponseSchema.parse(
        await manager.closeLocal(
          parseInbound('daemon/session/close', localOperationSchema, raw).sessionId,
          'close',
        ),
      ),
    abandon: async (_ctx, raw) =>
      StopSessionResponseSchema.parse(
        await manager.closeLocal(
          parseInbound('daemon/session/abandon', localOperationSchema, raw).sessionId,
          'abandon',
        ),
      ),
    requestReset: async (_ctx, raw) => {
      manager.requestReset(
        parseInbound('daemon/session/requestReset', localOperationSchema, raw).sessionId,
      )
      return { scheduled: true }
    },
    gitStatus: async (_ctx, raw) =>
      GitStatusResponseSchema.parse(
        await manager.gitStatus(
          parseInbound('daemon/session/gitStatus', localOperationSchema, raw).sessionId,
        ),
      ),
    contextUsage: async (_ctx, raw) =>
      SessionContextUsageResponseSchema.parse(
        await manager.contextUsage(
          parseInbound('daemon/session/contextUsage', localOperationSchema, raw).sessionId,
        ),
      ),
    runtimeInfo: async (_ctx, raw) =>
      SessionRuntimeInfoResponseSchema.parse(
        await manager.runtimeInfo(
          parseInbound('daemon/session/runtimeInfo', localOperationSchema, raw).sessionId,
        ),
      ),
    readUnread: async (_ctx, raw) =>
      SessionUnreadResponseSchema.parse(
        await manager.readUnread(
          parseInbound('daemon/session/readUnread', localOperationSchema, raw).sessionId,
        ),
      ),
    credentialUse: async (_ctx, raw) => {
      const params = parseInbound('daemon/session/credentialUse', credentialUseSchema, raw)
      return SessionCredentialUseResponseSchema.parse(
        await manager.credentialUse(params.sessionId, params.credentialId),
      )
    },
    credentialCleanup: async (_ctx, raw) => {
      const params = parseInbound('daemon/session/credentialCleanup', credentialCleanupSchema, raw)
      return { cleaned: await manager.credentialCleanup(params.taskId, params.credentialId) }
    },
    repoUse: async (_ctx, raw) => {
      const params = parseInbound('daemon/session/repoUse', repoUseSchema, raw)
      return SessionRepoUseResponseSchema.parse(
        await manager.repoUse(params.sessionId, {
          repoId: params.repoId,
          name: params.name,
          repoType: params.repoType,
          gitUrl: params.gitUrl,
          branch: params.branch,
          localPath: params.localPath,
          computerId: params.computerId,
        }),
      )
    },
    eventsAvailable: async (_ctx, raw) =>
      EventsAvailableResponseSchema.parse(
        manager.eventsAvailable(
          parseInbound('daemon/session/eventsAvailable', eventsAvailableSchema, raw).sessionId,
        ),
      ),
    status: async (_ctx, raw) => {
      const params = parseInbound('daemon/session/status', statusSchema, raw)
      return SessionStatusResponseSchema.parse(
        manager.status(params.sessionIds ?? manager.listSessionIds()),
      )
    },
  }
}
