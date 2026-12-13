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
import { resolveOpenCodeCompactionBuffer } from '../runtime/compaction-capability'
import { buildExternalProductSpawnInvocation } from '../runtime/external-product'
import { extractSemver } from '../runtime/version-utils'
import {
  type ProviderFormat,
  type ResolvedModelInfo,
  resolveProviderModelInfo,
} from './model-utils'

/** 官方 MiMo Provider 在 MiMo Code 内置 models.dev 目录里的 provider id。 */
export const MIMO_OFFICIAL_PROVIDER_KEY = 'xiaomi'

export interface OpencodeProviderConfig {
  providerId: number
  /**
   * OpenCode/MiMo provider key。命中官方 MiMo 时用官方 id（继承官方目录能力），
   * 否则用 providerId 字符串。
   */
  providerKey: string
  apiKey: string
  baseURL: string
  modelID: string
  /** Provider format: 'anthropic' or 'openai' — determines SDK package and baseURL handling */
  format: ProviderFormat
  /**
   * 模型输入/输出模态，向 runtime 声明模型能力（如识图）。
   *
   * 自配 provider 的裸 {id,name} 条目没有任何能力位，mimocode 的视觉子 Agent 调度
   * （actor models --vision，按 capabilities.input.image===true 过滤）会跳过它，
   * 转而去挑内置公共目录里未配置、无凭证的模型（实测 401），因此默认声明 text+image。
   *
   * 命中官方 MiMo 时不写该字段：让 MiMo Code 内置的 models.dev 官方目录按模型给出
   * 真实能力（音频/图片/视频），避免我们手写能力位。
   */
  modalities?: { input: string[]; output: string[] }
  /**
   * OpenAI 兼容协议的推理强度，写入模型 `options.reasoningEffort`。
   *
   * 只在 daemon 声明 modelApi=openai.chat 且配置了 reasoningEffort 时下发；
   * anthropic 协议与官方目录模型不写（避免无关选项改变引擎默认行为）。
   */
  reasoningEffort?: string
}

/**
 * 上下文压缩配置：百分比阈值 + 模型窗口 + 产品版本。
 *
 * 引擎字段随产品版本变化，所以版本判断放在 buildConfig（同一处写 config 形状），
 * adapter 只透传 daemon 解析出的事实。
 */
export interface OpencodeCompactionOptions {
  /** 压缩触发阈值百分比（30–90）。 */
  percent: number
  /** 模型声明的上下文窗口（tokens）。 */
  contextWindow: number
  /** 外部产品 `--version` 输出；决定用 buffer 百分比还是 reserved tokens。 */
  productVersion: string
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
  /** 该 runtime 启动时强制注入的环境变量；在调用方 contextEnv 之后写入，不可被覆盖。 */
  forceEnv?: Record<string, string>
}

const COMMAND_CONFIGS: Record<string, CommandConfig> = {
  opencode: { configEnvVar: 'OPENCODE_CONFIG_CONTENT' },
  mimo: {
    configEnvVar: 'MIMOCODE_CONFIG_CONTENT',
    // 关闭 MiMo 自带的 checkpoint writer / prune / rebuild：不再蒸馏会话写
    // checkpoint.md，也不在阈值处插 boundary 重建上下文。
    forceEnv: { MIMOCODE_DISABLE_CHECKPOINT: '1' },
  },
}

/**
 * opencode / mimo 引擎的启动 invocation。
 *
 * 与 daemon 其它外部产品共用同一份构建器：Windows 走 ComSpec 启动 .cmd/.bat shim，Android 走
 * 兼容层的显式入口 `linux-run`（接入器进程自身不带预载库），其余平台直接 exec 目标。
 */
export function buildRuntimeSpawnInvocation(
  executable: string,
  args: string[],
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): { executable: string; args: string[] } {
  const platform = options.platform ?? process.platform
  return buildExternalProductSpawnInvocation(platform, executable, args, options.env ?? process.env)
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
  /** 额外注入到 server 进程的 Runtime 专用环境变量。 */
  contextEnv?: Record<string, string>
  /** V1 server 的访问根目录；MiMo 会拒绝根目录之外的 session directory。 */
  cwd?: string
  /** 子进程基础环境；内置模式传入已清理 provider 残留的 session 环境。 */
  baseEnv?: Record<string, string>
  /** 追加到 server config 的 instruction 文件路径（MiMo 用它交付系统提示词）。 */
  instructions?: string[]
  /** 上下文压缩配置；阈值或窗口缺失时不下发，由引擎默认值决定。 */
  compaction?: OpencodeCompactionOptions
}

export async function createPerSessionServer(
  serveCommand: string,
  providers: OpencodeProviderConfig[],
  options: CreatePerSessionServerOptions,
): Promise<ServerInstance> {
  // 0 providers = builtin mode: the server keeps the session config (tools /
  // permissions) but omits the provider block, so the engine reads its own
  // configured providers/auth instead.
  const config = buildConfig(providers, serveCommand === 'opencode', options)

  // opencode → SDK 内联改写（保留 SDK 原版语义 + 增加 pid 返回）
  if (serveCommand === 'opencode') {
    console.log(`[opencode-server] Starting "${serveCommand}" per-session via inline spawn...`)

    const envVars: Record<string, string> = {
      ...(options.baseEnv ?? (process.env as Record<string, string>)),
      ...options.contextEnv,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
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

  const env = buildOpencodeSpawnEnv(
    options.baseEnv ?? process.env,
    cfg.configEnvVar,
    config,
    options.contextEnv,
  )
  // forceEnv 最后写入，保证 runtime 专属开关不被 contextEnv 覆盖。
  Object.assign(env, cfg.forceEnv)

  const args = ['serve', '--port=0', '--hostname=127.0.0.1']

  console.log(`[opencode-server] Starting "${serveCommand}" per-session via custom spawn...`)

  const invocation = buildRuntimeSpawnInvocation(options.executable, args, { env })
  const proc: ChildProcess = spawn(invocation.executable, invocation.args, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    detached: process.platform !== 'win32',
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
  options: { officialProviderKey?: string; reasoningEffort?: string } = {},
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

  // 官方目录只在 provider key 为官方 id 时生效；且音频必须走 OpenAI 兼容 SDK，
  // anthropic 协议即使命中官方也不走目录（@ai-sdk/anthropic 不支持音频）。
  const official = options.officialProviderKey !== undefined && info.format === 'openai'

  return {
    providerId,
    providerKey: official ? options.officialProviderKey! : String(providerId),
    apiKey,
    baseURL,
    modelID: info.modelID,
    format: info.format,
    ...(official
      ? {}
      : {
          // 与 deepseekharness 的 imageCapableModel 同一假设：自配模型默认按具备
          // 图片输入声明，使视觉子 Agent 调度命中配置的模型，而不是内置公共目录里
          // 未配置、无凭证的模型（实测目录模型 401）。
          modalities: { input: ['text', 'image'], output: ['text'] },
        }),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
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

/** POSIX owns a detached group; Windows keeps the shim in the desktop Job. */
function killCustomServerProcessGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === 'win32' || proc.pid === undefined) {
    proc.kill(signal)
    return
  }
  process.kill(-proc.pid, signal)
}

function buildConfig(
  providers: OpencodeProviderConfig[],
  unattendedPermissions: boolean,
  options: { instructions?: string[]; compaction?: OpencodeCompactionOptions } = {},
): Record<string, unknown> {
  const provider: Record<string, unknown> = {}
  for (const p of providers) {
    const isAnthropic = p.format === 'anthropic'
    const official = p.providerKey === MIMO_OFFICIAL_PROVIDER_KEY
    provider[p.providerKey] = {
      // 官方 provider 只放行配置的模型，避免整份官方目录挂到我们的网关上被子
      // Agent 选中（无凭证目录模型 401）。
      ...(official ? { whitelist: [p.modelID] } : {}),
      npm: isAnthropic ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible',
      options: {
        apiKey: p.apiKey,
        baseURL: p.baseURL,
      },
      models: {
        [p.modelID]: {
          id: p.modelID,
          name: p.modelID,
          // models.dev 目录风格字段；实测只有它会被映射为
          // capabilities.input.image 等能力位（input 数组/capabilities 对象均无效）。
          ...(p.modalities ? { modalities: p.modalities } : {}),
          ...(p.reasoningEffort ? { options: { reasoningEffort: p.reasoningEffort } } : {}),
        },
      },
    }
  }
  // 禁用交互式工具：daemon 无人值守场景下，question 会让模型绕过
  // beecodeai comment create 与用户通信，用户看不到原生工具的输出。
  return {
    ...(providers.length > 0 ? { provider } : {}),
    ...(options.instructions ? { instructions: options.instructions } : {}),
    ...(options.compaction ? { compaction: buildCompactionConfig(options.compaction) } : {}),
    tools: { question: false },
    ...(unattendedPermissions ? { permission: { '*': 'allow', question: 'deny' } } : {}),
  }
}

/**
 * 上下文压缩的引擎字段。
 *
 * opencode 1.20 起 `compaction.buffer` 是百分比字符串；1.19（及 MiMo 0.x）只有
 * `compaction.reserved`（tokens）。两者语义相同（窗口里预留多少给压缩过程），
 * 所以按版本二选一，绝不同时写。
 */
function buildCompactionConfig(compaction: OpencodeCompactionOptions): Record<string, unknown> {
  const { bufferPercent, reservedTokens } = resolveOpenCodeCompactionBuffer(
    compaction.contextWindow,
    compaction.percent,
  )
  return usesCompactionBuffer(compaction.productVersion)
    ? { auto: true, buffer: `${bufferPercent}%` }
    : { auto: true, reserved: reservedTokens }
}

/**
 * 产品版本是否使用 buffer 百分比（>= 1.20）。
 *
 * 只比较 major/minor：1.20.0-rc.1 已带新字段，按 semver 全量比较会被判成旧的。
 * 版本无法解析时按当前 1.19 行为处理（reserved），保留压缩能力。
 */
function usesCompactionBuffer(productVersion: string): boolean {
  const match = extractSemver(productVersion)?.match(/^(\d+)\.(\d+)/)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 1 || (major === 1 && minor >= 20)
}

/** 从 stdout 解析 server 就绪 URL */
function parseListeningUrl(line: string): string | null {
  const m = line.match(/server listening on (https?:\/\/\S+)/)
  return m ? m[1] : null
}
