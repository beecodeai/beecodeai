/**
 * OpenCode 协议族 Server — per-session server factory
 *
 * 每个 OpenCode / MiMo session 启动独立 server，不再使用共享 server pool。
 * Server 生命周期绑定 session：创建时启动，close 时 kill。
 *
 * - opencode 路径：SDK 内联改写，Node.js spawn 启动 + pid 返回（资源管控需求）
 * - mimo / 其他路径：使用自定义 spawn（--port 0 原子分配 + stdout 正则解析
 *   + /global/health 健康检查二次确认）
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import {
  type ProviderFormat,
  type ResolvedModelInfo,
  resolveProviderModelInfo,
} from './model-utils'

export interface OpencodeProviderConfig {
  providerId: number
  apiKey: string
  baseURL: string
  modelID: string
  /** Provider format: 'anthropic' or 'openai' — determines SDK package and baseURL handling */
  format: ProviderFormat
}

export interface ServerInstance {
  url: string
  /** server 进程 PID（用于 attachPid 到 cgroup）；SDK 启动时可能为 undefined */
  pid?: number
  close(): void
  /** 订阅 server 子进程退出；返回取消订阅函数。 */
  onExit?(listener: (code: number | null, signal: NodeJS.Signals | null) => void): () => void
}

function subscribeToServerExit(
  proc: ChildProcess,
  listener: (code: number | null, signal: NodeJS.Signals | null) => void,
): () => void {
  let active = true
  const exitCode = proc.exitCode
  const exitSignal = proc.signalCode

  // createPerSessionServer removes its readiness listener before resolving. An
  // exit in the interval before the session subscribes must still be observed.
  if (exitCode != null || exitSignal != null) {
    queueMicrotask(() => {
      if (active) listener(exitCode, exitSignal)
    })
    return () => {
      active = false
    }
  }

  const onServerExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (active) listener(code, signal)
  }
  proc.once('exit', onServerExit)
  return () => {
    active = false
    proc.removeListener('exit', onServerExit)
  }
}

// ─── command → spawn/env 映射 ─────────────────────────────────────────

interface CommandConfig {
  /** 配置注入环境变量名 */
  configEnvVar: string
}

const COMMAND_CONFIGS: Record<string, CommandConfig> = {
  opencode: { configEnvVar: 'OPENCODE_CONFIG_CONTENT' },
  mimo: { configEnvVar: 'MIMOCODE_CONFIG_CONTENT' },
}

export function buildRuntimeSpawnInvocation(
  executable: string,
  args: string[],
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): { executable: string; args: string[] } {
  const platform = options.platform ?? process.platform
  const extension = win32.extname(executable).toLowerCase()
  if (platform === 'win32' && (extension === '.bat' || extension === '.cmd')) {
    return {
      executable: options.env?.ComSpec ?? process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', executable, ...args],
    }
  }
  return { executable, args }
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

/**
 * 构造 mimo/其他自定义 spawn 的 server 子进程 env。
 *
 * 继承 baseEnv（Worker 已 finalize 的 sessionEnv），再注入 config。
 * OpenCode/MiMo 的 server 子进程因此与同一 session 的其它 Runtime 子进程共享
 * cwd、用户登录环境、beecodeai CLI 与 command-guard wrapper。
 *
 * @param baseEnv - 基础环境（通常 process.env）
 * @param configEnvVar - 配置写入的 env 变量名
 * @param config - server 配置对象（JSON 序列化后写入）
 */
export function buildOpencodeSpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  configEnvVar: string,
  config: unknown,
  contextEnv?: Record<string, string>,
): Record<string, string> {
  return {
    ...(baseEnv as Record<string, string>),
    ...contextEnv,
    [configEnvVar]: JSON.stringify(config),
  }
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
export interface CreatePerSessionServerOptions {
  /** Capability 探测得到的外部产品绝对路径。 */
  executable: string
  /** 回调：进程 spawn 成功后立即调用，用于将 PID 提前挂入 cgroup。
   *  不传→不 attach（探测/临时路径）；传→spawn 后立即执行，失败则 kill+抛错。 */
  onSpawn?: (pid: number) => Promise<void>
  /** V2 config 目录路径（opencode.json 所在目录）。
   *  如果提供，设置 OPENCODE_CONFIG_DIR env，V2 runtime 从此目录读 provider/agent 配置。 */
  v2ConfigDir?: string
  /** 额外注入到 server 进程的 Runtime 专用环境变量。 */
  contextEnv?: Record<string, string>
  /** V1 server 的访问根目录；MiMo 会拒绝根目录之外的 session directory。 */
  cwd?: string
}

export async function createPerSessionServer(
  serveCommand: string,
  providers: OpencodeProviderConfig[],
  options: CreatePerSessionServerOptions,
): Promise<ServerInstance> {
  if (providers.length === 0) {
    throw new Error(`Cannot start "${serveCommand}" server with 0 providers`)
  }

  const config = buildConfig(providers)

  // opencode → SDK 内联改写（保留 SDK 原版语义 + 增加 pid 返回）
  if (serveCommand === 'opencode') {
    console.log(`[opencode-server] Starting "${serveCommand}" per-session via inline spawn...`)

    const envVars: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...options.contextEnv,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    }
    if (options.v2ConfigDir) {
      envVars.OPENCODE_CONFIG_DIR = options.v2ConfigDir
    }

    const invocation = buildRuntimeSpawnInvocation(
      options.executable,
      ['serve', '--hostname=127.0.0.1', '--port=0'],
      { env: envVars },
    )
    const proc: ChildProcess = spawn(invocation.executable, invocation.args, {
      cwd: options.cwd,
      env: envVars,
      stdio: 'pipe',
    })

    // 提前 attach：spawn 后立即将 PID 挂入 cgroup（消除逃逸窗口）
    const spawnPid = proc.pid
    if (options.onSpawn) {
      if (spawnPid === undefined) {
        // PID 缺失 → fail-closed：kill 进程、不进入 ready 等待
        try {
          proc.kill('SIGKILL')
        } catch {
          /* already dead */
        }
        throw new Error(
          `Server opencode spawn succeeded but PID missing (required by resource scope)`,
        )
      }
      // 不 await — attach 与 ready 并行，ready resolve 时 join 结果
    }
    const attachPromise =
      spawnPid !== undefined && options.onSpawn ? options.onSpawn(spawnPid) : Promise.resolve()

    const onStderr = (chunk: Buffer) => {
      const text = chunk.toString().trim()
      if (text) {
        for (const line of text.split('\n')) {
          console.error(`[opencode-server:stderr] ${line}`)
        }
      }
    }
    proc.stderr?.on('data', onStderr)

    proc.on('error', (err: Error) => {
      console.error(`[opencode-server] opencode process error:`, err.message)
    })

    return new Promise<ServerInstance>((resolve, reject) => {
      const startupTimeout = 30_000
      let stdoutBuffer = ''
      let settled = false

      const cleanup = () => {
        if (settled) return
        settled = true
        clearTimeout(timeoutTimer)
        proc.stdout?.removeListener('data', onStdout)
        proc.stderr?.removeListener('data', onStderr)
        proc.removeListener('exit', onExit)
        proc.removeListener('error', onError)
        stdoutBuffer = ''
      }

      // attach 失败 → fail-closed：杀进程 + 拒绝
      // （与 exit / timeout / error 共享 settled 互斥保护）
      attachPromise.catch((err: Error) => {
        if (settled) return
        cleanup()
        try {
          proc.kill('SIGKILL')
        } catch {
          /* already dead */
        }
        reject(new Error(`Failed to attach PID ${spawnPid} to resource scope: ${err.message}`))
      })

      const onStdout = (chunk: Buffer) => {
        if (settled) return
        stdoutBuffer += chunk.toString()
        const lines = stdoutBuffer.split('\n')
        for (const line of lines) {
          if (line.startsWith('opencode server listening')) {
            const m = line.match(/on\s+(https?:\/\/[^\s]+)/)
            if (m) {
              const url = m[1]
              // ready 命中 → 等待 attach 完成（无论成败），收束两条分支
              attachPromise.then(
                () => {
                  if (settled) return
                  cleanup()
                  console.log(`[opencode-server] opencode ready at ${url}`)
                  resolve({
                    url,
                    pid: proc.pid,
                    close() {
                      try {
                        proc.kill('SIGTERM')
                      } catch {
                        /* already dead */
                      }
                    },
                    onExit(listener) {
                      return subscribeToServerExit(proc, listener)
                    },
                  })
                },
                // attach 已失败 → catch 分支已 reject，这里不重复处理
                () => {
                  /* attach failure already handled by catch above */
                },
              )
              return
            }
          }
        }
      }
      proc.stdout?.on('data', onStdout)

      const onExit = (code: number | null) => {
        cleanup()
        try {
          proc.kill('SIGKILL')
        } catch {
          // already dead
        }
        const tail = stdoutBuffer.slice(-500)
        reject(
          new Error(
            `Server opencode exited with code ${code} before becoming ready. ` +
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

      const timeoutTimer = setTimeout(() => {
        if (settled) return
        cleanup()
        try {
          proc.kill('SIGKILL')
        } catch {
          // already dead
        }
        const tail = stdoutBuffer.slice(-500)
        reject(
          new Error(
            `Server opencode startup timed out after ${startupTimeout}ms. ` +
              `stdout tail: ${tail || '(empty)'}`,
          ),
        )
      }, startupTimeout)
    })
  }

  // ─── mimo / 其他：自定义 spawn ───────────────────────────────────
  const cfg = getCommandConfig(serveCommand)

  const env = buildOpencodeSpawnEnv(process.env, cfg.configEnvVar, config, options.contextEnv)

  const args = ['serve', '--port=0', '--hostname=127.0.0.1']

  console.log(`[opencode-server] Starting "${serveCommand}" per-session via custom spawn...`)

  const invocation = buildRuntimeSpawnInvocation(options.executable, args, { env })
  const proc: ChildProcess = spawn(invocation.executable, invocation.args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    detached: true,
    env,
    stdio: 'pipe',
  })

  // 提前 attach：spawn 后立即将 PID 挂入 cgroup（消除逃逸窗口）
  const spawnPid = proc.pid
  if (options.onSpawn) {
    if (spawnPid === undefined) {
      try {
        killCustomServerProcessGroup(proc, 'SIGKILL')
      } catch {
        /* already dead */
      }
      throw new Error(
        `Server "${serveCommand}" spawn succeeded but PID missing (required by resource scope)`,
      )
    }
  }
  const attachPromise =
    spawnPid !== undefined && options.onSpawn ? options.onSpawn(spawnPid) : Promise.resolve()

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

    // attach 失败 → fail-closed：杀进程 + 拒绝
    attachPromise.catch((err: Error) => {
      if (settled) return
      cleanup()
      try {
        killCustomServerProcessGroup(proc, 'SIGKILL')
      } catch {
        /* already dead */
      }
      reject(new Error(`Failed to attach PID ${spawnPid} to resource scope: ${err.message}`))
    })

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
          // health ok → 等待 attach 完成再 resolve
          attachPromise.then(
            () => {
              if (settled) return
              cleanup()
              console.log(`[opencode-server] "${serveCommand}" ready at ${url}`)
              resolve({
                url,
                pid: proc.pid,
                close() {
                  try {
                    killCustomServerProcessGroup(proc, 'SIGTERM')
                  } catch {
                    /* already dead */
                  }
                },
                onExit(listener) {
                  return subscribeToServerExit(proc, listener)
                },
              })
            },
            // attach 已失败 → catch 分支已 reject，不重复处理
            () => {
              /* attach failure already handled by catch above */
            },
          )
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
        killCustomServerProcessGroup(proc, 'SIGKILL')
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
        killCustomServerProcessGroup(proc, 'SIGKILL')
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
        killCustomServerProcessGroup(proc, 'SIGKILL')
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
  providerId: number,
  providerEnv: Record<string, string>,
): OpencodeProviderConfig | undefined {
  const info: ResolvedModelInfo | undefined = resolveProviderModelInfo(providerEnv)
  if (!info) return undefined

  const isAnthropic = info.format === 'anthropic'
  const baseURL = (
    isAnthropic ? providerEnv.ANTHROPIC_BASE_URL : providerEnv.OPENAI_BASE_URL
  ).trim()
  if (!baseURL) {
    throw new Error(
      `OpenCode provider ${providerId}: ${isAnthropic ? 'ANTHROPIC_BASE_URL' : 'OPENAI_BASE_URL'} is required`,
    )
  }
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

/** MiMo's launcher execs a child binary; signal the detached group so no server child is orphaned. */
function killCustomServerProcessGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid === undefined) {
    proc.kill(signal)
    return
  }
  process.kill(-proc.pid, signal)
}

function buildConfig(providers: OpencodeProviderConfig[]): Record<string, unknown> {
  const provider: Record<string, unknown> = {}
  for (const p of providers) {
    const isAnthropic = p.format === 'anthropic'
    provider[p.providerId] = {
      npm: isAnthropic ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible',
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
  // 禁用交互式工具：daemon 无人值守场景下，question 会让模型绕过
  // beecodeai comment create 与 Boss 通信，Boss 看不到原生工具的输出。
  // V1 path (MiMoCode) 用此 config，V2 path 的 tool 禁用在 buildV2Config 中。
  return { provider, tools: { question: false } }
}

/** 从 stdout 解析 server 就绪 URL */
function parseListeningUrl(line: string): string | null {
  const m = line.match(/server listening on (https?:\/\/\S+)/)
  return m ? m[1] : null
}

// ─── V2 Config (opencode.json via OPENCODE_CONFIG_DIR) ─────────────────

/** V2 agent 名称前缀（每个 session 生成唯一 agent 名） */
const V2_AGENT_PREFIX = 'beecodeai'

/**
 * daemon 的 OpenCode agent 无法处理交互式 permission 请求：非 question 工具必须自动执行。
 * question 同时必须拒绝，确保与 Boss 的通信只经 beecodeai comment create。
 */
const UNATTENDED_V2_AGENT_PERMISSION = { '*': 'allow', question: 'deny' }

/**
 * 构建 V2 项目的 opencode.json 内容。
 *
 * 包含 provider 配置（与 V1 格式相同）和 agent 配置（含 model + system prompt）。
 * V2 runtime 通过 OPencode_CONFIG_DIR 读此文件。
 */
function buildV2Config(
  providers: OpencodeProviderConfig[],
  systemPrompt?: string,
): Record<string, unknown> {
  const config: Record<string, unknown> = {}

  // Provider 配置（与 V1 格式相同，V2 也认）
  const provider: Record<string, unknown> = {}
  for (const p of providers) {
    const isAnthropic = p.format === 'anthropic'
    provider[p.providerId] = {
      npm: isAnthropic ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible',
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
  config.provider = provider

  // Agent 配置（含 model + system prompt）
  if (providers.length > 0) {
    const p = providers[0]
    const agentName = `${V2_AGENT_PREFIX}-${p.providerId}`
    const agent: Record<string, unknown> = {
      model: `${p.providerId}/${p.modelID}`,
      permission: UNATTENDED_V2_AGENT_PERMISSION,
      tools: {
        question: false,
      },
    }
    if (systemPrompt) {
      agent.prompt = systemPrompt
    }
    config.agent = { [agentName]: agent }
  }

  return config
}

/** 返回当前 session 的 V2 agent 名称（供 v2.session.create 使用） */
export function getV2AgentName(providerId: number): string {
  return `${V2_AGENT_PREFIX}-${providerId}`
}

/**
 * 创建 V2 config 目录并写入 opencode.json。
 *
 * @returns config 目录绝对路径（OPENCODE_CONFIG_DIR 的值）
 */
export function createV2ConfigDir(
  configDir: string,
  providers: OpencodeProviderConfig[],
  systemPrompt?: string,
): string {
  mkdirSync(configDir, { recursive: true })

  const config = buildV2Config(providers, systemPrompt)
  const content = JSON.stringify(config, null, 2)
  writeFileSync(join(configDir, 'opencode.json'), content, 'utf-8')

  return configDir
}

/**
 * 清理 V2 config 目录。
 *
 * session close 时调用，删除 opencode.json + config 子目录。
 */
export function cleanupV2ConfigDir(configDir: string): void {
  rmSync(configDir, { recursive: true, force: true })
}
