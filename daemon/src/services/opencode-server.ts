/**
 * OpenCode Server 单例 — daemon 级别，真正 lazy 启动
 *
 * initOpencodeServer() 只保存 provider 配置，不启动 server。
 * 首次 getOpencodeServerUrl() 调用时才触发 server 启动。
 * daemon shutdown 时 closeOpencodeServer() 清理子进程。
 */

import { createOpencodeServer } from '@opencode-ai/sdk'
import type { ModelProviderRow } from '../db/model-providers'

export interface OpencodeProviderConfig {
  providerId: string
  apiKey: string
  baseURL: string
  modelID: string
}

interface ServerState {
  providers: OpencodeProviderConfig[]
  promise: Promise<{ url: string; close(): void }> | null
}

const state: ServerState = {
  providers: [],
  promise: null,
}
let initialized = false

/**
 * 获取单例 server URL。首次调用时启动 server（lazy）。
 * 启动失败时自动重置状态，下次调用可重试。
 */
export async function getOpencodeServerUrl(): Promise<string> {
  if (!initialized) {
    throw new Error('OpenCode server not initialized. Call initOpencodeServer() first.')
  }

  if (!state.promise) {
    state.promise = startServer(state.providers)
  }

  const server = await state.promise
  return server.url
}

/**
 * 初始化 opencode server 配置（幂等）。
 * 仅保存 providers，不启动 server — 启动延迟到首次 getOpencodeServerUrl() 调用。
 */
export function initOpencodeServer(providers: OpencodeProviderConfig[]): void {
  if (initialized) return
  initialized = true
  state.providers = providers

  if (providers.length === 0) {
    console.log('[opencode-server] No providers configured, skipping')
  }
}

/** 关闭 opencode server 单例（幂等） */
export async function closeOpencodeServer(): Promise<void> {
  if (!state.promise) return
  try {
    const server = await state.promise
    server.close()
    console.log('[opencode-server] Server closed')
  } catch (e) {
    console.warn(
      '[opencode-server] Failed to close server:',
      e instanceof Error ? e.message : String(e),
    )
  } finally {
    state.promise = null
  }
}

// ─── private helpers ────────────────────────────────────────────────

/**
 * 确保 baseURL 以 /v1 结尾。
 *
 * @ai-sdk/anthropic 的 baseURL 用于构造 {baseURL}/messages 端点，
 * 默认 baseURL 为 https://api.anthropic.com/v1（含 /v1）。
 * 自定义 baseURL 时需保持一致，否则请求路径缺失 /v1 段。
 *
 * 对齐 Anthropic SDK 行为：Anthropic API 端点统一为 {baseURL}/v1/messages。
 *
 * 注意：仅处理 URL 尾部。若 baseURL 在中段包含 /v1/（如 https://proxy/v1/anthropic），
 * 会错误追加。实际场景中 baseURL 来自 ANTHROPIC_BASE_URL 环境变量，
 * 不会出现此情况，如需支持请改为检查整个路径段。
 */
function normalizeBaseURL(url: string): string {
  // 去掉尾部斜杠，统一为无尾斜杠
  const trimmed = url.endsWith('/') ? url.slice(0, -1) : url
  // 已以 /v1 结尾（匹配整个 path 段，避免 /api/v1 或 /v1/ 中段误判）
  if (trimmed.endsWith('/v1')) return trimmed
  return `${trimmed}/v1`
}

function buildConfig(providers: OpencodeProviderConfig[]): Record<string, unknown> {
  const provider: Record<string, unknown> = {}
  for (const p of providers) {
    provider[p.providerId] = {
      npm: '@ai-sdk/anthropic',
      options: {
        apiKey: p.apiKey,
        baseURL: normalizeBaseURL(p.baseURL),
      },
      models: {
        [p.modelID]: {
          id: p.modelID,
          name: p.modelID,
        },
      },
    }
  }
  return { provider }
}

async function startServer(
  providers: OpencodeProviderConfig[],
): Promise<{ url: string; close(): void }> {
  try {
    const result = await createOpencodeServer({
      port: 0,
      timeout: 15000,
      config: buildConfig(providers) as Record<string, unknown>,
    })
    console.log(`[opencode-server] Server started at ${result.url}`)
    return result
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error(`[opencode-server] Failed to start server: ${msg}`)
    state.promise = null
    throw error
  }
}

// ─── public helpers ─────────────────────────────────────────────────

/**
 * 从 model_providers 列表构建 opencode provider 配置。
 * 只提取有 ANTHROPIC_AUTH_TOKEN + model 的 provider。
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
      console.warn(`[opencode-server] Provider ${p.id} has no model configured, skipping`)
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
