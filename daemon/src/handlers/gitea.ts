import { z } from 'zod'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import { giteaClear, giteaStatus, startGiteaConfigure } from '../services/gitea-configure'

const configureSchema = z.object({
  giteaUrl: z.string().min(1).max(2000),
  giteaUsername: z.string().min(1).max(200),
  token: z.string().min(1).max(4096),
  gitUserName: z.string().min(1).max(200),
  gitUserEmail: z.string().min(1).max(320),
})

const statusSchema = z.object({
  giteaUrl: z.string().min(1).max(2000).optional(),
  gitUserName: z.string().min(1).max(200).optional(),
  gitUserEmail: z.string().min(1).max(320).optional(),
})

const clearSchema = z.object({
  giteaUrl: z.string().min(1).max(2000),
  gitUserName: z.string().min(1).max(200).optional(),
  gitUserEmail: z.string().min(1).max(320).optional(),
})

function parseParams<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success)
    throw new RpcError('InvalidParams', parsed.error.issues[0]?.message ?? 'Invalid params')
  return parsed.data
}

/** 三个 Gitea RPC 的 handler 工厂；三个 RPC 都返回同一个 GiteaStatus。 */
export function createGiteaHandlers() {
  const configure: RpcHandler = async (_ctx, raw) =>
    startGiteaConfigure(parseParams(configureSchema, raw))
  const status: RpcHandler = async (_ctx, raw) => giteaStatus(parseParams(statusSchema, raw))
  const clear: RpcHandler = async (_ctx, raw) => giteaClear(parseParams(clearSchema, raw))
  return { configure, status, clear }
}
