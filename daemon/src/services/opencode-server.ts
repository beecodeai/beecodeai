/**
 * OpenCode Server 单例 — daemon 级别，lazy 启动
 *
 * 首次 opencode session 创建时启动一个 per-daemon server，
 * config 中注册所有 opencode agent 绑定的 provider（多 provider 隔离 API key）。
 * daemon shutdown 时 server.close() 清理子进程。
 */

import { createOpencodeServer } from '@opencode-ai/sdk'
import type { ModelProviderRow } from '../db/model-providers'

export interface OpencodeProviderConfig {
  providerId: string
  apiKey: string
  baseURL: string
  modelID: string
}

let serverPromise: Promise<{ url: string; close(): void }> | undefined
let started = false

/** 等待单例 server URL（lazy：首次调用时触发 server 启动） */
export async function getOpencodeServerUrl(): Promise<string> {
  if (!serverPromise) {
    throw new Error('OpenCode server not initialized. Call initOpencodeServer() first.')
  }
  const server = await serverPromise
  return server.url
}

/**
 * 初始化 opencode server（幂等）。
 *
 * 仅保存 providers，实际 server 在首次 getOpencodeServerUrl() 调用时才启动（lazy）。
 * 启动失败时自动重置状态，下次调用可重试。
 */
export function initOpencodeServer(providers: OpencodeProviderConfig[]): void {
  if (started) return
  started = true

  if (providers.length === 0) {
    console.log('[opencode-server] No providers configured, skipping')
    return
  }

  const providerConfig: Record<string, unknown> = {}

  for (const p of providers) {
    providerConfig[p.providerId] = {
      npm: '@ai-sdk/anthropic',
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

  // lazy：首次 getOpencodeServerUrl() 调用时才启动 server
  // 启动失败时重置 started/ serverPromise，允许下次 session 创建时重试
  serverPromise = (async () => {
    try {
      const result = await createOpencodeServer({
        port: 0,
        timeout: 15000,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        config: { provider: providerConfig } as any,
      })
      console.log(`[opencode-server] Server started at ${result.url}`)
      return result
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[opencode-server] Failed to start server: ${msg}`)
      // 重置状态，下次调用可重试
      serverPromise = undefined
      started = false
      throw error
    }
  })()
}

/** 关闭 opencode server 单例（幂等） */
export async function closeOpencodeServer(): Promise<void> {
  if (!serverPromise) return
  try {
    const server = await serverPromise
    server.close()
    console.log('[opencode-server] Server closed')
  } catch (e) {
    console.warn(
      '[opencode-server] Failed to close server:',
      e instanceof Error ? e.message : String(e),
    )
  } finally {
    serverPromise = undefined
  }
}

/**
 * 从 model_providers 列表构建 opencode provider 配置。
 *
 * 只提取有 ANTHROPIC_AUTH_TOKEN 的 provider。
 */
export function buildOpencodeProviders(
  providers: ModelProviderRow[],
  agentProviderIds: Set<string>,
): OpencodeProviderConfig[] {
  const result: OpencodeProviderConfig[] = []

  for (const p of providers) {
    if (!agentProviderIds.has(p.id)) continue

    const apiKey = p.env.ANTHROPIC_AUTH_TOKEN
    const baseURL = p.env.ANTHROPIC_BASE_URL
    if (!apiKey) continue

    const modelFull = p.env.OPENCODE_MODEL || p.env.ANTHROPIC_MODEL
    if (!modelFull) {
      console.warn(
        `[opencode-server] Provider ${p.id} has no OPENCODE_MODEL or ANTHROPIC_MODEL, skipping`,
      )
      continue
    }
    const modelID = modelFull.split('/').pop()
    if (!modelID) continue

    result.push({
      providerId: p.id,
      apiKey,
      baseURL: baseURL || 'https://api.anthropic.com',
      modelID,
    })
  }

  return result
}
