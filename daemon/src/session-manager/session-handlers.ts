import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'
import type { SessionManager } from './session-manager'

const id = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim().length > 0)
const ensureSchema = z.object({ session_id: id, task_id: id, agent_id: id }).strict()
const messagesSchema = z
  .object({
    session_id: id,
    after_seq: z.number().int().nonnegative().default(0),
    before_seq: z.number().int().positive().optional(),
    limit: z.number().int().positive().max(1_000).default(50),
  })
  .strict()
const localOperationSchema = z.object({ session_id: id }).strict()
const cleanupSchema = z.object({ session_id: id }).strict()
const eventsAvailableSchema = z.object({ session_id: id }).strict()
const stopSchema = z.object({ session_id: id, reason: z.string().min(1).max(256) }).strict()
const statusSchema = z
  .object({ session_ids: z.array(id).max(1_000).optional() })
  .strict()
  .superRefine((value, ctx) => {
    if (value.session_ids && new Set(value.session_ids).size !== value.session_ids.length)
      ctx.addIssue({ code: 'custom', path: ['session_ids'], message: 'duplicate session ID' })
  })

export function createDaemonSessionHandlers(manager: SessionManager): {
  ensure: RpcHandler
  stop: RpcHandler
  status: RpcHandler
  eventsAvailable: RpcHandler
  messages: RpcHandler
  messagesStream: RpcHandler
  cleanup: RpcHandler
  interrupt: RpcHandler
  close: RpcHandler
  abandon: RpcHandler
  gitStatus: RpcHandler
  contextUsage: RpcHandler
} {
  return {
    ensure: async (_ctx, raw) =>
      manager.ensure(parseInbound('daemon/session/ensure', ensureSchema, raw)),
    stop: async (_ctx, raw) => manager.stop(parseInbound('daemon/session/stop', stopSchema, raw)),
    messages: async (_ctx, raw) =>
      manager.messages(parseInbound('daemon/session/messages', messagesSchema, raw)),
    messagesStream: async (_ctx, raw) =>
      manager.openMessageStream(
        parseInbound(
          'daemon/session/messages-stream',
          messagesSchema.pick({ session_id: true, after_seq: true }),
          raw,
        ),
      ),
    cleanup: async (_ctx, raw) =>
      manager.cleanup(parseInbound('daemon/session/cleanup', cleanupSchema, raw).session_id),
    interrupt: async (_ctx, raw) =>
      manager.interrupt(
        parseInbound('daemon/session/interrupt', localOperationSchema, raw).session_id,
      ),
    close: async (_ctx, raw) =>
      manager.closeLocal(
        parseInbound('daemon/session/close', localOperationSchema, raw).session_id,
        'close',
      ),
    abandon: async (_ctx, raw) =>
      manager.closeLocal(
        parseInbound('daemon/session/abandon', localOperationSchema, raw).session_id,
        'abandon',
      ),
    gitStatus: async (_ctx, raw) =>
      manager.gitStatus(
        parseInbound('daemon/session/git-status', localOperationSchema, raw).session_id,
      ),
    contextUsage: async (_ctx, raw) =>
      manager.contextUsage(
        parseInbound('daemon/session/context-usage', localOperationSchema, raw).session_id,
      ),
    eventsAvailable: async (_ctx, raw) =>
      manager.eventsAvailable(
        parseInbound('daemon/session/events-available', eventsAvailableSchema, raw).session_id,
      ),
    status: async (_ctx, raw) => {
      const params = parseInbound('daemon/session/status', statusSchema, raw)
      return manager.status(params.session_ids ?? manager.listSessionIds())
    },
  }
}
