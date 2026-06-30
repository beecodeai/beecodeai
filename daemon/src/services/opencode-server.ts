/**
 * OpenCode Server 单例 — daemon 级别，lazy 启动
 *
 * 首次 opencode session 创建时启动一个 per-daemon server，
 * config 中注册所有 opencode agent 绑定的 provider（多 provider 隔离 API key）。
 * daemon shutdown 时 server.close() 清理子进程。
 *
 * 架构：
 *   daemon 启动
 *     └─ createOpencodeServer({ config: { provider: { mimotpro: { api:"anthropic", ... }, ... } } })
 *          └─ 所有 opencode session 共用此 server
 */

import { createOpencodeServer } from '@opencode-ai/sdk'
import type { ModelProviderRow } from '../db/model-providers'

/** 从 model_providers env 构建 opencode config */
export interface OpencodeProviderConfig {
  /** provider ID（= model_providers.id） */
  providerId: string
  /** API key */
  apiKey: string
  /** Base URL */
  baseURL: string
  /** 模型 ID */
  modelID: string
}

/** opencode server 单例的引用，undefined 表示尚未启动 */
let serverPromise: Promise<{ url: string; close(): void }> | undefined

/** 等待单例 server 启动 */
export async function getOpencodeServerUrl(): Promise<string> {
  if (!serverPromise) {
    throw new Error('OpenCode server not initialized. Call initOpencodeServer() first.')
  }
  const server = await serverPromise
  return server.url
}

/**
 * 初始化 opencode server（幂等，lazy）。
 *
 * @param providers — 所有 opencode agent 绑定的 provider 配置列表
 */
export function initOpencodeServer(providers: OpencodeProviderConfig[]): void {
  if (serverPromise) return // 已初始化

  const providerConfig: Record<string, Record<string, unknown>> = {}

  for (const p of providers) {
    providerConfig[p.providerId] = {
      api: 'anthropic',
      options: {
        apiKey: p.apiKey,
        baseURL: p.baseURL,
      },
      models: {
        [p.modelID]: {
          id: p.modelID,
          name: p.modelID,
        },
      },
    }
  }

  serverPromise = createOpencodeServer({
    port: 0,
    timeout: 15000,
    config: { provider: providerConfig },
  } as Parameters<typeof createOpencodeServer>[0])

  // 不 await — 让调用方在首次使用时 await getOpencodeServerUrl()
}

/**
 * 关闭 opencode server 单例。
 *
 * 幂等，已关闭或未初始化时调用无副作用。
 */
export async function closeOpencodeServer(): Promise<void> {
  if (!serverPromise) return
  try {
    const server = await serverPromise
    server.close()
  } catch {
    // server 启动失败时 serverPromise 可能 reject
  } finally {
    serverPromise = undefined
  }
}

/**
 * 从 model_providers 列表构建 opencode provider 配置。
 *
 * 只提取有 ANTHROPIC_AUTH_TOKEN 的 provider（opencode 当前仅支持 anthropic api）。
 * 后续扩展 openai 等其他 provider 时扩展此函数。
 *
 * @param providers — 所有 model_providers
 * @param agentProviderIds — 所有 opencode agent 绑定的 provider_id 集合
 */
export function buildOpencodeProviders(
  providers: ModelProviderRow[],
  agentProviderIds: Set<string>,
): OpencodeProviderConfig[] {
  const result: OpencodeProviderConfig[] = []

  for (const p of providers) {
    // 只处理 opencode agent 使用的 provider
    if (!agentProviderIds.has(p.id)) continue

    const apiKey = p.env.ANTHROPIC_AUTH_TOKEN
    const baseURL = p.env.ANTHROPIC_BASE_URL
    if (!apiKey) continue

    // model: OPENCODE_MODEL 或 ANTHROPIC_MODEL，格式 "anthropic/model-id"
    const modelFull = p.env.OPENCODE_MODEL || p.env.ANTHROPIC_MODEL
    const modelID = modelFull ? modelFull.split('/').pop()! : 'claude-sonnet-4-6'

    result.push({
      providerId: p.id,
      apiKey,
      baseURL: baseURL || 'https://api.anthropic.com',
      modelID,
    })
  }

  return result
}
