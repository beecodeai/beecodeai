/**
 * OpenCode 协议族 Server Pool — daemon 级别，多 serve command 支持
 *
 * 管理多个 server 实例（opencode / mimo / kilo），每个 serveCommand 一个 server。
 * 所有 server lazy 启动：首次 getOpencodeServerUrl() 调用时触发。
 * daemon shutdown 时 closeOpencodeServer() 清理所有子进程。
 *
 * 不依赖 @opencode-ai/sdk 的 createOpencodeServer()（硬编码 opencode 命令），
 * 使用 cross-spawn 自启 server + 健康检查确认就绪。
 */

import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import spawn from 'cross-spawn'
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

interface ServerState {
  providers: OpencodeProviderConfig[]
  promise: Promise<ServerInstance> | null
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

// ─── server pool ──────────────────────────────────────────────────────

const servers = new Map<string, ServerState>()

function getServerState(serveCommand: string): ServerState {
  let s = servers.get(serveCommand)
  if (!s) {
    s = { providers: [], promise: null }
    servers.set(serveCommand, s)
  }
  return s
}

/**
 * 获取指定 serveCommand 的 server URL。首次调用时启动 server（lazy）。
 * 启动失败时自动重置状态，下次调用可重试。
 */
export async function getOpencodeServerUrl(serveCommand: string = 'opencode'): Promise<string> {
  const s = getServerState(serveCommand)
  if (s.providers.length === 0) {
    throw new Error(
      `OpenCode server "${serveCommand}" not initialized. Call initOpencodeServer() first.`,
    )
  }

  if (!s.promise) {
    s.promise = startCompatServer(serveCommand, s.providers)
  }

  const server = await s.promise
  return server.url
}

/**
 * 初始化指定 serveCommand 的 server 配置（幂等）。
 * 仅保存 providers，不启动 server — 启动延迟到首次 getOpencodeServerUrl() 调用。
 */
export function initOpencodeServer(
  serveCommand: string,
  providers: OpencodeProviderConfig[],
): void {
  const s = getServerState(serveCommand)
  // 已有 providers 则不覆盖（幂等）
  if (s.providers.length > 0) return
  s.providers = providers

  if (providers.length === 0) {
    console.log(`[opencode-server] No providers for "${serveCommand}", skipping`)
  } else {
    console.log(
      `[opencode-server] "${serveCommand}" initialized with ${providers.length} provider(s): ${providers.map((p) => p.providerId).join(', ')}`,
    )
  }
}

/**
 * 重启所有 server — 关闭现有 server，用新 providers 重新初始化。
 *
 * 内部完成所有 close → 重置 → init（server 在下次
 * getOpencodeServerUrl() 调用时 lazy 启动）。
 *
 * @param providersMap — serveCommand → providers 映射
 */
export async function restartOpencodeServer(
  providersMap: Map<string, OpencodeProviderConfig[]>,
): Promise<void> {
  await closeOpencodeServer()
  servers.clear()
  for (const [cmd, providers] of providersMap) {
    initOpencodeServer(cmd, providers)
  }
}

/** 获取所有 server 状态（供 daemon/info 查询） */
export function getOpencodeServerStatus(): Record<
  string,
  { providerCount: number; running: boolean }
> {
  const result: Record<string, { providerCount: number; running: boolean }> = {}
  for (const [cmd, s] of servers) {
    result[cmd] = {
      providerCount: s.providers.length,
      running: s.promise !== null,
    }
  }
  return result
}

/** 关闭所有 server（幂等）。不传 serveCommand 则关闭全部。 */
export async function closeOpencodeServer(serveCommand?: string): Promise<void> {
  const targets = serveCommand
    ? ([[serveCommand, servers.get(serveCommand)]] as const)
    : [...servers.entries()]

  for (const [cmd, s] of targets) {
    if (!s?.promise) continue
    try {
      const server = await s.promise
      server.close()
      console.log(`[opencode-server] Server "${cmd}" closed`)
    } catch (e) {
      console.warn(
        `[opencode-server] Failed to close server "${cmd}":`,
        e instanceof Error ? e.message : String(e),
      )
    } finally {
      if (s) s.promise = null
    }
  }
}

// ─── private helpers ────────────────────────────────────────────────

/** 查找空闲端口 */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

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

/**
 * 启动兼容 server（不依赖 SDK createOpencodeServer）。
 *
 * 1. 找空闲端口
 * 2. spawn `<cmd> serve --port <port> --hostname 127.0.0.1`
 * 3. 注入配置（command → configEnvVar 映射）
 * 4. 等待健康检查通过 + stdout 就绪消息
 * 5. 返回 { url, close }
 */
async function startCompatServer(
  serveCommand: string,
  providers: OpencodeProviderConfig[],
): Promise<ServerInstance> {
  const cfg = getCommandConfig(serveCommand)
  const port = await findFreePort()
  const url = `http://127.0.0.1:${port}`
  const config = buildConfig(providers)

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    [cfg.configEnvVar]: JSON.stringify(config),
  }

  const args = ['serve', `--port=${port}`, `--hostname=127.0.0.1`]

  console.log(`[opencode-server] Starting "${serveCommand}" on port ${port}...`)

  const proc: ChildProcess = spawn(cfg.spawnCmd, args, { env, stdio: 'pipe' })

  // stdout 监听 "server listening" 就绪消息（二次确认）
  let stdoutBuffer = ''
  proc.stdout?.on('data', (chunk: Buffer) => {
    stdoutBuffer += chunk.toString()
    const lines = stdoutBuffer.split('\n')
    for (const line of lines) {
      const m = line.match(/server listening on (https?:\/\/\S+)/)
      if (m) {
        console.log(`[opencode-server] "${serveCommand}" stdout: ${line.trim()}`)
      }
    }
  })

  // stderr 转发到 daemon 日志
  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim()
    if (text) {
      for (const line of text.split('\n')) {
        console.error(`[${serveCommand}-server:stderr] ${line}`)
      }
    }
  })

  // 进程异常退出
  proc.on('error', (err: Error) => {
    console.error(`[opencode-server] "${serveCommand}" process error:`, err.message)
  })

  return new Promise<ServerInstance>((resolve, reject) => {
    const healthTimeout = 15_000

    // 定时器：健康检查
    const check = async () => {
      const healthy = await waitForHealth(url, healthTimeout)
      if (healthy) {
        clearExitHandler()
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
      } else {
        clearExitHandler()
        const tail = stdoutBuffer.slice(-500)
        reject(
          new Error(
            `Server "${serveCommand}" failed health check after ${healthTimeout}ms. ` +
              `stdout tail: ${tail || '(empty)'}`,
          ),
        )
      }
    }

    // 进程提前退出处理
    let exitHandled = false
    const clearExitHandler = () => {
      if (exitHandled) return
      exitHandled = true
      proc.removeListener('exit', onExit)
    }

    const onExit = (code: number | null) => {
      clearExitHandler()
      const tail = stdoutBuffer.slice(-500)
      reject(
        new Error(
          `Server "${serveCommand}" exited with code ${code} before health check. ` +
            `stdout tail: ${tail || '(empty)'}`,
        ),
      )
    }
    proc.on('exit', onExit)

    // 启动健康检查
    check()
  })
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
