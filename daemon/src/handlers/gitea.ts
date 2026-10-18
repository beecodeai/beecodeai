import { z } from 'zod'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  type GiteaServiceOptions,
  giteaClear,
  giteaStatus,
  startGiteaConfigure,
} from '../services/gitea-configure'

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

export interface GiteaHandlerConfig {
  serverUrl: string | null
  buildId?: string | null
}

/** 三个 Gitea RPC 的 handler 工厂；三个 RPC 都返回同一个 GiteaStatus。 */
export function createGiteaHandlers(getConfig: () => GiteaHandlerConfig) {
  const options = (): GiteaServiceOptions => {
    const config = getConfig()
    const value: GiteaServiceOptions = { serverUrl: config.serverUrl }
    if (config.buildId !== undefined) value.buildId = config.buildId
    return value
  }
  const configure: RpcHandler = async (_ctx, raw) => {
    const params = parseParams(configureSchema, raw)
    return startGiteaConfigure(params, options())
  }
  const status: RpcHandler = async (_ctx, raw) => {
    const params = parseParams(statusSchema, raw)
    return giteaStatus(params, options())
  }
  const clear: RpcHandler = async (_ctx, raw) => {
    const params = parseParams(clearSchema, raw)
    return giteaClear(params, options())
  }
  return { configure, status, clear }
}
