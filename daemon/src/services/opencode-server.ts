/**
 * OpenCode Server 单例 — daemon 级别，真正 lazy 启动
 *
 * initOpencodeServer() 只保存 provider 配置，不启动 server。
 * 首次 getOpencodeServerUrl() 调用时才触发 server 启动。
 * daemon shutdown 时 closeOpencodeServer() 清理子进程。
 */

import { createOpencodeServer } from '@opencode-ai/sdk'
import type { ModelProviderRow } from '../db/model-providers'
import {
  type ProviderFormat,
  type ResolvedModelInfo,
  resolveProviderModelInfo,
} from './model-utils'

export interface OpencodeProviderConfig {
  providerId: string
  apiKey: string
  baseURL: string
  modelID: string
  /** Provider format: 'anthropic' or 'openai' — determines SDK package and baseURL handling */
  format: ProviderFormat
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

/**
 * 重启 opencode server — 关闭现有 server 并重置状态。
 *
 * 调用方负责从 DB 重新读取 provider 配置并通过 initOpencodeServer() 重新初始化。
 * Server 在下次 getOpencodeServerUrl() 调用时 lazy 启动。
 */
export async function restartOpencodeServer(providers: OpencodeProviderConfig[]): Promise<void> {
  if (initialized) {
    await closeOpencodeServer()
    state.providers = []
    initialized = false
  }
  initOpencodeServer(providers)
}

/** 获取 opencode server 状态（供 daemon/info 查询） */
export function getOpencodeServerStatus(): {
  initialized: boolean
  running: boolean
  url: string | null
  providerCount: number
} {
  return {
    initialized,
    running: state.promise !== null,
    url: null, // promise 未 resolve 时 URL 不可知，由调用方 try-await
    providerCount: state.providers.length,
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
 * 仅用于 Anthropic format。
 * @ai-sdk/anthropic 的 baseURL 用于构造 {baseURL}/messages 端点，
 * 默认 baseURL 为 https://api.anthropic.com/v1（含 /v1）。
 * 自定义 baseURL 时需保持一致，否则请求路径缺失 /v1 段。
 */
function normalizeBaseURL(url: string): string {
  const trimmed = url.endsWith('/') ? url.slice(0, -1) : url
  if (trimmed.endsWith('/v1')) return trimmed
  return `${trimmed}/v1`
}

function buildConfig(providers: OpencodeProviderConfig[]): Record<string, unknown> {
  const provider: Record<string, unknown> = {}
  for (const p of providers) {
    const isAnthropic = p.format === 'anthropic'
    provider[p.providerId] = {
      npm: isAnthropic ? '@ai-sdk/anthropic' : '@ai-sdk/openai',
      options: {
        apiKey: p.apiKey,
        // Anthropic: normalize to /v1; OpenAI: pass through as-is
        baseURL: isAnthropic ? normalizeBaseURL(p.baseURL) : p.baseURL,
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
 *
 * Fallback 链（使用共享 resolveProviderModelInfo 确保与 client 端一致）：
 *   1. ANTHROPIC_AUTH_TOKEN 存在 → anthropic format, modelID 从 ANTHROPIC_MODEL 取
 *   2. OPENAI_API_KEY 存在 → openai format, modelID 从 OPENAI_MODEL 取
 *   3. 都不存在 → 跳过此 provider
 *
 * 模型名中的 [1m]/[128k] 后缀由 resolveProviderModelInfo 内部剥离。
 * 不再读取 OPENCODE_MODEL（已废弃）。
 */
export function buildOpencodeProviders(
  providers: ModelProviderRow[],
  agentProviderIds: Set<string>,
): OpencodeProviderConfig[] {
  const result: OpencodeProviderConfig[] = []

  for (const p of providers) {
    if (!agentProviderIds.has(p.id)) continue

    const info: ResolvedModelInfo | undefined = resolveProviderModelInfo(p.env)
    if (!info) continue

    const isAnthropic = info.format === 'anthropic'
    // trim 首尾空格（运行时读取层防御，修复已存的脏数据如 baseURL 尾空格导致请求 URL 非法）
    const baseURL = (
      isAnthropic
        ? p.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'
        : p.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
    ).trim()
    const apiKey = (isAnthropic ? p.env.ANTHROPIC_AUTH_TOKEN : p.env.OPENAI_API_KEY).trim()

    result.push({
      providerId: p.id,
      apiKey,
      baseURL,
      modelID: info.modelID,
      format: info.format,
    })
  }

  return result
}
