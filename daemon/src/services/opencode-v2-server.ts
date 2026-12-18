/**
 * OpenCode v2 Server — per-session `opencode serve` lifecycle.
 *
 * v2 与 v1 的差异都收在这里：
 * - 启动输出为 `server listening on ...`，没有 `opencode ` 前缀；
 * - 需要 HTTP Basic 鉴权（用户名固定 opencode，密码由 OPENCODE_PASSWORD 注入）；
 * - 配置走 v2 的 `providers` / `permissions` / `compaction` / `instructions` 结构。
 *
 * MiMo 仍使用 opencode-server.ts 的 v1 分支；本模块只服务 OpenCode v2。
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { OpenCode, type OpenCodeClient } from '@opencode/client'
import type {
  OpencodeCompactionOptions,
  OpencodeProviderConfig,
  ServerInstance,
} from './opencode-server'
import { buildRuntimeSpawnInvocation } from './opencode-server'

export interface OpenCodeV2ServerOptions {
  executable: string
  cwd: string
  providers: OpencodeProviderConfig[]
  /** 系统提示词文件绝对路径；v2 prompt 没有 system 字段，用 config instructions 注入。 */
  systemPromptFile?: string
  compaction?: OpencodeCompactionOptions
  baseEnv?: Record<string, string>
  contextEnv?: Record<string, string>
  onSpawn?: (pid: number) => Promise<void>
  /** 测试注入；默认随机。 */
  password?: string
  /** 测试注入；默认 30s。 */
  startupTimeoutMs?: number
}

export interface OpenCodeV2ServerInstance extends ServerInstance {
  baseUrl: string
  username: 'opencode'
  password: string
}

export function generateOpenCodeServerPassword(): string {
  return randomBytes(32).toString('base64url')
}

/** 官方 v2 Promise 客户端 + Basic 鉴权头。 */
export function createOpenCodeV2Client(server: {
  baseUrl: string
  password: string
}): OpenCodeClient {
  const authorization = `Basic ${Buffer.from(`opencode:${server.password}`, 'utf8').toString('base64')}`
  return OpenCode.make({ baseUrl: server.baseUrl, headers: { authorization } })
}

/** v2 provider 的 package 名；Anthropic 自定义端点用 anthropic-compatible。 */
function providerPackage(format: OpencodeProviderConfig['format']): string {
  return format === 'anthropic'
    ? '@opencode/ai/providers/anthropic-compatible'
    : '@opencode/ai/providers/openai-compatible'
}

export function buildOpenCodeV2Config(
  providers: readonly OpencodeProviderConfig[],
  options: { instructions?: readonly string[]; compaction?: OpencodeCompactionOptions } = {},
): Record<string, unknown> {
  const providerConfig: Record<string, unknown> = {}
  for (const p of providers) {
    providerConfig[p.providerKey] = {
      name: p.providerKey,
      package: providerPackage(p.format),
      settings: { baseURL: p.baseURL, apiKey: p.apiKey },
      models: {
        [p.modelID]: {
          name: p.modelID,
          ...(p.modalities
            ? {
                capabilities: {
                  tools: true,
                  input: [...p.modalities.input],
                  output: [...p.modalities.output],
                },
              }
            : {}),
          ...(p.reasoningEffort ? { settings: { reasoningEffort: p.reasoningEffort } } : {}),
        },
      },
    }
  }
  return {
    ...(providers.length > 0 ? { providers: providerConfig } : {}),
    ...(options.instructions && options.instructions.length > 0
      ? { instructions: [...options.instructions] }
      : {}),
    ...(options.compaction
      ? { compaction: { auto: true, buffer: `${100 - options.compaction.percent}%` } }
      : {}),
    tools: { question: false },
    permissions: [
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'question', resource: '*', effect: 'deny' },
    ],
  }
}

function subscribeToServerExit(
  proc: ChildProcess,
  listener: (code: number | null, signal: NodeJS.Signals | null) => void,
): () => void {
  let active = true
  proc.once('exit', (code, signal) => {
    if (active) listener(code, signal)
  })
  return () => {
    active = false
  }
}

async function waitForHealth(url: string, password: string, timeoutMs: number): Promise<boolean> {
  const authorization = `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${url}/api/info`, { headers: { authorization } })
      if (resp.ok) return true
    } catch {
      // not ready yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return false
}

/** 从 stdout 解析 v2 就绪 URL；v2 行首没有 `opencode ` 前缀。 */
export function parseOpenCodeV2ListeningUrl(line: string): string | null {
  const match = line.match(/server listening on (https?:\/\/\S+)/)
  return match?.[1] ?? null
}

export async function createOpenCodeV2Server(
  options: OpenCodeV2ServerOptions,
): Promise<OpenCodeV2ServerInstance> {
  const password = options.password ?? generateOpenCodeServerPassword()
  const config = buildOpenCodeV2Config(options.providers, {
    ...(options.systemPromptFile ? { instructions: [options.systemPromptFile] } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
  })
  const env: Record<string, string> = {
    ...(options.baseEnv ?? (process.env as Record<string, string>)),
    ...options.contextEnv,
    OPENCODE_PASSWORD: password,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  }
  const invocation = buildRuntimeSpawnInvocation(
    options.executable,
    ['serve', '--hostname=127.0.0.1', '--port=0'],
    { env },
  )
  const proc = spawn(invocation.executable, invocation.args, {
    cwd: options.cwd,
    env,
    stdio: 'pipe',
  })

  if (options.onSpawn) {
    if (proc.pid === undefined) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // already dead
      }
      throw new Error('OpenCode v2 server spawn succeeded but PID missing')
    }
  }
  const attachPromise =
    options.onSpawn && proc.pid !== undefined ? options.onSpawn(proc.pid) : Promise.resolve()

  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim()
    if (text) {
      for (const line of text.split('\n')) console.error(`[opencode-v2-server:stderr] ${line}`)
    }
  })
  proc.on('error', (error: Error) => {
    console.error('[opencode-v2-server] process error:', error.message)
  })

  return new Promise<OpenCodeV2ServerInstance>((resolve, reject) => {
    const startupTimeout = options.startupTimeoutMs ?? 30_000
    let settled = false
    let stdoutBuffer = ''
    let pendingUrl: string | null = null
    let pollTimer: ReturnType<typeof setInterval> | undefined

    const cleanup = () => {
      if (settled) return
      settled = true
      if (pollTimer) clearInterval(pollTimer)
      clearTimeout(timeoutTimer)
      proc.stdout?.removeListener('data', onStdout)
      proc.removeListener('exit', onExit)
      proc.removeListener('error', onError)
    }

    const fail = (error: Error) => {
      if (settled) return
      cleanup()
      try {
        proc.kill('SIGKILL')
      } catch {
        // already dead
      }
      reject(error)
    }

    const onStdout = (chunk: Buffer) => {
      stdoutBuffer += chunk.toString()
      const lines = stdoutBuffer.split('\n')
      for (const line of lines) {
        const url = parseOpenCodeV2ListeningUrl(line)
        if (url) pendingUrl = url
      }
    }
    proc.stdout?.on('data', onStdout)

    const onExit = (code: number | null) => {
      fail(
        new Error(
          `OpenCode v2 server exited with code ${code} before becoming ready. stdout tail: ${stdoutBuffer.slice(-500) || '(empty)'}`,
        ),
      )
    }
    const onError = (error: Error) => fail(error)
    proc.on('exit', onExit)
    proc.on('error', onError)

    const checkReady = async () => {
      if (settled || !pendingUrl) return
      const url = pendingUrl
      pendingUrl = null
      const healthy = await waitForHealth(url, password, 5_000)
      if (settled) return
      if (!healthy) return
      try {
        await attachPromise
      } catch (error) {
        fail(
          new Error(
            `Failed to attach OpenCode v2 server PID ${proc.pid} to resource scope: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        return
      }
      cleanup()
      resolve({
        url,
        baseUrl: url,
        username: 'opencode',
        password,
        ...(proc.pid !== undefined ? { pid: proc.pid } : {}),
        close() {
          try {
            proc.kill('SIGTERM')
          } catch {
            // already dead
          }
        },
        onExit(listener) {
          return subscribeToServerExit(proc, listener)
        },
      })
    }

    pollTimer = setInterval(() => {
      void checkReady()
    }, 250)

    const timeoutTimer = setTimeout(() => {
      fail(
        new Error(
          `OpenCode v2 server startup timed out after ${startupTimeout}ms. stdout tail: ${stdoutBuffer.slice(-500) || '(empty)'}`,
        ),
      )
    }, startupTimeout)
  })
}
