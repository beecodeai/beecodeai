/**
 * OpenCode 协议族 Server — per-session server factory
 *
 * 每个 OpenCode / MiMo session 启动独立 server，不再使用共享 server pool。
 * Server 生命周期绑定 session：创建时启动，close 时 kill。
 *
 * - opencode 路径委托 SDK 的 createOpencodeServer() 启动
 * - mimo / 其他路径使用自定义 spawn（--port 0 原子分配 + stdout 正则解析
 *   + /global/health 健康检查二次确认）
 */

import { type ChildProcess, spawn } from 'node:child_process'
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

interface ServerInstance {
  url: string
  close(): void
}

// ─── command → spawn/env 映射 ─────────────────────────────────────────

interface CommandConfig {
  /** spawn 命令名 */
  spawnCmd: string
  /** 配置注入环境变量名 */
  configEnvVar: string
}

const COMMAND_CONFIGS: Record<string, CommandConfig> = {
  opencode: { spawnCmd: 'opencode', configEnvVar: 'OPENCODE_CONFIG_CONTENT' },
  mimo: { spawnCmd: 'mimo', configEnvVar: 'MIMOCODE_CONFIG_CONTENT' },
}

function getCommandConfig(serveCommand: string): CommandConfig {
  const cfg = COMMAND_CONFIGS[serveCommand]
  if (!cfg) {
    throw new Error(
      `Unknown serve command: "${serveCommand}". Supported: ${Object.keys(COMMAND_CONFIGS).join(', ')}`,
    )
  }
  return cfg
}

// ─── per-session server factory ────────────────────────────────────────

/**
 * 创建并启动 per-session server。
 *
 * 每个 session 调用一次，返回独立 server 实例。调用方负责在 session 关闭时
 * 调用 server.close() 清理子进程。
 *
 * @param serveCommand — CLI 命令名（'opencode' | 'mimo'）
 * @param providers — 当前 session 的 provider 配置（通常只有 1 个）
 * @returns { url, close } — server URL 和清理函数
 */
export async function createPerSessionServer(
  serveCommand: string,
  providers: OpencodeProviderConfig[],
): Promise<ServerInstance> {
  if (providers.length === 0) {
    throw new Error(`Cannot start "${serveCommand}" server with 0 providers`)
  }

  const config = buildConfig(providers)

  // opencode → 委托 SDK
  if (serveCommand === 'opencode') {
    const { createOpencodeServer } = await import('@opencode-ai/sdk')
    console.log(`[opencode-server] Starting "${serveCommand}" per-session via SDK...`)
    return createOpencodeServer({
      port: 0,
      timeout: 30_000,
      config: config as Record<string, unknown>,
    })
  }

  // ─── mimo / 其他：自定义 spawn ───────────────────────────────────
  const cfg = getCommandConfig(serveCommand)

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    [cfg.configEnvVar]: JSON.stringify(config),
  }

  const args = ['serve', '--port=0', '--hostname=127.0.0.1']

  console.log(`[opencode-server] Starting "${serveCommand}" per-session via custom spawn...`)

  const proc: ChildProcess = spawn(cfg.spawnCmd, args, {
    env,
    stdio: 'pipe',
  })

  // stdout 累积 + server URL 捕获
  let stdoutBuffer = ''
  let pendingUrl: string | null = null
  const onStdout = (chunk: Buffer) => {
    stdoutBuffer += chunk.toString()
    const lines = stdoutBuffer.split('\n')
    for (const line of lines) {
      const url = parseListeningUrl(line)
      if (url) {
        console.log(`[opencode-server] "${serveCommand}" stdout: ${line.trim()}`)
        pendingUrl = url
      }
    }
  }
  proc.stdout?.on('data', onStdout)

  // stderr 转发到 daemon 日志
  const onStderr = (chunk: Buffer) => {
    const text = chunk.toString().trim()
    if (text) {
      for (const line of text.split('\n')) {
        console.error(`[${serveCommand}-server:stderr] ${line}`)
      }
    }
  }
  proc.stderr?.on('data', onStderr)

  proc.on('error', (err: Error) => {
    console.error(`[opencode-server] "${serveCommand}" process error:`, err.message)
  })

  return new Promise<ServerInstance>((resolve, reject) => {
    const healthTimeout = 30_000
    let settled = false

    const cleanup = () => {
      if (settled) return
      settled = true
      clearInterval(pollInterval)
      proc.stdout?.removeListener('data', onStdout)
      proc.stderr?.removeListener('data', onStderr)
      proc.removeListener('exit', onExit)
      proc.removeListener('error', onError)
      stdoutBuffer = ''
      pendingUrl = null
    }

    // 轮询 pendingUrl（stdout 捕获）→ 健康检查确认
    let checking = false
    const checkUrl = async () => {
      if (settled) return
      const url = pendingUrl
      if (!url || checking) return
      checking = true
      try {
        if (settled) return
        const healthy = await waitForHealth(url, 5000)
        if (settled) return
        if (healthy) {
          cleanup()
          console.log(`[opencode-server] "${serveCommand}" ready at ${url}`)
          resolve({
            url,
            close() {
              try {
                proc.kill('SIGTERM')
              } catch {
                // already dead
              }
            },
          })
          return
        }
        console.warn(
          `[opencode-server] "${serveCommand}" stdout reported ${url} but health check failed, retrying...`,
        )
        pendingUrl = null
      } finally {
        checking = false
      }
    }

    // 每 500ms 检查是否有新 URL
    const pollInterval = setInterval(checkUrl, 500)

    const onExit = (code: number | null) => {
      cleanup()
      // 进程非正常退出时 kill 防止残留
      try {
        proc.kill('SIGKILL')
      } catch {
        // already dead
      }
      const tail = stdoutBuffer.slice(-500)
      reject(
        new Error(
          `Server "${serveCommand}" exited with code ${code} before becoming ready. ` +
            `stdout tail: ${tail || '(empty)'}`,
        ),
      )
    }
    proc.on('exit', onExit)

    const onError = (err: Error) => {
      cleanup()
      try {
        proc.kill('SIGKILL')
      } catch {
        // already dead
      }
      reject(err)
    }
    proc.on('error', onError)

    // 兜底：30s 超时
    setTimeout(() => {
      if (settled) return
      cleanup()
      // 超时时 kill 进程防止泄漏
      try {
        proc.kill('SIGKILL')
      } catch {
        // already dead
      }
      const tail = stdoutBuffer.slice(-500)
      reject(
        new Error(
          `Server "${serveCommand}" startup timed out after ${healthTimeout}ms. ` +
            `stdout tail: ${tail || '(empty)'}`,
        ),
      )
    }, healthTimeout)
  })
}

// ─── public helpers ─────────────────────────────────────────────────

/**
 * 从单个 provider 的 env 构建 OpencodeProviderConfig。
 *
 * per-session server 专用：只构造当前 agent 的 provider，不依赖全局 provider 表。
 *
 * Fallback 链（使用共享 resolveProviderModelInfo）：
 *   1. ANTHROPIC_AUTH_TOKEN 存在 → anthropic format, modelID 从 ANTHROPIC_MODEL 取
 *   2. OPENAI_API_KEY 存在 → openai format, modelID 从 OPENAI_MODEL 取
 *   3. 都不存在 → 返回 undefined
 */
export function buildOpencodeProviderFromEnv(
  providerId: string,
  providerEnv: Record<string, string>,
): OpencodeProviderConfig | undefined {
  const info: ResolvedModelInfo | undefined = resolveProviderModelInfo(providerEnv)
  if (!info) return undefined

  const isAnthropic = info.format === 'anthropic'
  const baseURL = (
    isAnthropic
      ? providerEnv.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'
      : providerEnv.OPENAI_BASE_URL || 'https://api.openai.com/v1'
  ).trim()
  const apiKey = (
    isAnthropic ? providerEnv.ANTHROPIC_AUTH_TOKEN : providerEnv.OPENAI_API_KEY
  ).trim()

  return {
    providerId,
    apiKey,
    baseURL,
    modelID: info.modelID,
    format: info.format,
  }
}

/**
 * 从 model_providers 列表构建 opencode provider 配置（批量，用于 daemon 级操作）。
 *
 * @deprecated per-session 路径请使用 buildOpencodeProviderFromEnv()。
 * 本函数保留供测试和兼容（daemon/restartOpencodeServer handler）。
 *
 * Fallback 链（使用共享 resolveProviderModelInfo 确保与 client 端一致）：
 *   1. ANTHROPIC_AUTH_TOKEN 存在 → anthropic format, modelID 从 ANTHROPIC_MODEL 取
 *   2. OPENAI_API_KEY 存在 → openai format, modelID 从 OPENAI_MODEL 取
 *   3. 都不存在 → 跳过此 provider
 *
 * 模型名中的 [1m]/[128k] 后缀由 resolveProviderModelInfo 内部剥离。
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

// ─── deprecated shared pool no-ops ────────────────────────────────────

/**
 * @deprecated 共享 server pool 已移除，per-session server 在 session 创建时自动启动。
 * 保留此空实现仅供 server.ts stop 路径兼容调用。
 */
export async function closeOpencodeServer(_serveCommand?: string): Promise<void> {
  // no-op: per-session servers are closed by OpenCodeRuntimeSession
}

/**
 * @deprecated 共享 server pool 已移除。
 * 保留此 no-op 供 daemon/restartOpencodeServer handler 兼容。
 */
export async function restartOpencodeServer(
  _providersMap: Map<string, OpencodeProviderConfig[]>,
): Promise<void> {
  // no-op: new sessions automatically get fresh servers
}

/**
 * @deprecated 共享 server pool 已移除，始终返回空状态。
 * 保留供 daemon/info handler 兼容。
 */
export function getOpencodeServerStatus(): Record<
  string,
  { providerCount: number; running: boolean }
> {
  return {}
}

/**
 * @deprecated 共享 server pool 已移除。per-session server 在 session 创建时自动启动。
 * 切勿调用此函数 — 调用会抛错以暴露未迁移的旧代码。
 */
export async function getOpencodeServerUrl(serveCommand: string = 'opencode'): Promise<string> {
  throw new Error(
    `getOpencodeServerUrl("${serveCommand}") is removed. ` +
      `Use createPerSessionServer() for per-session servers instead.`,
  )
}

/**
 * @deprecated 共享 server pool 已移除。per-session server 在 session 创建时自动启动。
 * 切勿调用此函数 — 调用会抛错以暴露未迁移的旧代码。
 */
export function initOpencodeServer(
  _serveCommand: string,
  _providers: OpencodeProviderConfig[],
): void {
  throw new Error(
    'initOpencodeServer() is removed. Use createPerSessionServer() for per-session servers instead.',
  )
}

// ─── private helpers ────────────────────────────────────────────────

/** 轮询健康检查直到 server 就绪或超时 */
async function waitForHealth(url: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const resp = await fetch(`${url}/global/health`)
      if (resp.ok) return true
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return false
}

/** 正常化 baseURL — Anthropic 格式确保以 /v1 结尾 */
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
      npm: isAnthropic ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible',
      options: {
        apiKey: p.apiKey,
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

/** 从 stdout 解析 server 就绪 URL */
function parseListeningUrl(line: string): string | null {
  const m = line.match(/server listening on (https?:\/\/\S+)/)
  return m ? m[1] : null
}
