import { z } from 'zod'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  configureGitea,
  type GiteaServiceOptions,
  giteaClear,
  giteaStatus,
} from '../services/gitea-configure'

const configureSchema = z.object({
  giteaUrl: z.string().min(1).max(2000),
  username: z.string().min(1).max(200),
  token: z.string().min(1).max(4096),
  userName: z.string().min(1).max(200),
  userEmail: z.string().min(1).max(320),
})

const statusSchema = z.object({
  giteaUrl: z.string().min(1).max(2000).optional(),
  userName: z.string().min(1).max(200).optional(),
  userEmail: z.string().min(1).max(320).optional(),
})

const clearSchema = z.object({ giteaUrl: z.string().min(1).max(2000) })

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

/** 三个 Gitea RPC 的 handler 工厂；serverUrl 来自 daemon 自身配置（拼同源 /dl）。 */
export function createGiteaHandlers(getConfig: () => GiteaHandlerConfig) {
  const configure: RpcHandler = async (_ctx, raw) => {
    const params = parseParams(configureSchema, raw)
    const config = getConfig()
    const options: GiteaServiceOptions = { serverUrl: config.serverUrl }
    if (config.buildId !== undefined) options.buildId = config.buildId
    return configureGitea(params, options)
  }
  const status: RpcHandler = async (_ctx, raw) => {
    const params = parseParams(statusSchema, raw)
    const config = getConfig()
    const options: GiteaServiceOptions = { serverUrl: config.serverUrl }
    if (config.buildId !== undefined) options.buildId = config.buildId
    return giteaStatus(params, options)
  }
  const clear: RpcHandler = async (_ctx, raw) => {
    const params = parseParams(clearSchema, raw)
    return giteaClear(params)
  }
  return { configure, status, clear }
}
