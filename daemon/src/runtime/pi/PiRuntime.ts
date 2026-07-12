/**
 * PiRuntime — IRuntime 的 Pi RPC 子进程实现
 *
 * 直接 spawn Pi CLI（node dist/cli.js --mode rpc），JSONL over stdin/stdout。
 * daemon 完全控制 spawn + attach 时机，对标 Goose client-connection.ts。
 *
 * Pi CLI: node_modules/@earendil-works/pi-coding-agent/dist/cli.js --mode rpc
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RuntimeCapabilities } from '../../resources/interface'
import { parseModelWithContextWindow } from '../../services/model-utils'
import { buildRuntimeEnv } from '../../services/runtime-env'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { buildImageReadGuardExtensionArgs, createReplyReminderState } from './hooks'
import { PiRuntimeSession } from './PiRuntimeSession'

// ─── Pi CLI 路径 ────────────────────────────────────────────────────

function getPiCliPath(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url))
  const daemonRoot = join(currentDir, '..', '..', '..')
  return join(daemonRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js')
}

// ─── JSONL Client ────────────────────────────────────────────────────

interface JsonlPendingRequest {
  resolve: (data: unknown) => void
  reject: (err: Error) => void
}

interface PiChildProcess {
  proc: ChildProcess
  pid: number
  /** 就绪 Promise（spawn 后首个 JSON 行 = 就绪） */
  readyPromise: Promise<void>
  send(command: Record<string, unknown>, timeoutMs?: number): Promise<unknown>
  /** 发送命令但不等待响应（fire-and-forget） */
  sendFireAndForget(command: Record<string, unknown>): void
  onEvent(listener: (event: unknown) => void): () => void
  onExit(listener: (code: number | null, signal: string | null) => void): void
  stop(): Promise<void>
}

function spawnPiCli(options: {
  cliPath: string
  cwd: string
  provider: string
  model: string
  env: Record<string, string>
  args: string[]
}): PiChildProcess {
  const cliArgs = [
    '--mode',
    'rpc',
    '--provider',
    options.provider,
    '--model',
    options.model,
    ...options.args,
  ]

  const proc = spawn('node', [options.cliPath, ...cliArgs], {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const pid = proc.pid
  if (pid == null) {
    // fail-fast: pid 必须在 spawn 后立即可用
    proc.kill('SIGKILL')
    throw new Error('PiRuntime: spawn returned without pid')
  }

  // ── 就绪检测 ──
  // 监听 stdout 首个 JSON 行作为就绪信号，createSession 在返回前 await
  let isReady = false
  let readyReject: ((err: Error) => void) | null = null
  const readyPromise: Promise<void> = new Promise<void>((resolve, reject) => {
    readyReject = reject
    const check = (): void => {
      if (isReady) {
        resolve()
        return
      }
      if (proc.exitCode != null) {
        reject(new Error(`Pi CLI exited before ready: exitCode=${proc.exitCode}`))
        return
      }
      setTimeout(check, 50)
    }
    check()
  })

  // 15 秒超时（对齐 Goose initialize 逻辑）
  const readyTimeout = setTimeout(() => {
    if (!isReady && readyReject) {
      proc.kill('SIGTERM')
      readyReject(new Error('Pi CLI ready timeout after 15s'))
    }
  }, 15000)

  // 监听进程退出
  proc.on('exit', (code, signal) => {
    if (!isReady && readyReject) {
      readyReject(new Error(`Pi CLI exited before ready: code=${code}, signal=${signal}`))
    }
  })

  // ── 事件监听器 ──
  const eventListeners: Array<(event: unknown) => void> = []
  const exitListeners: Array<(code: number | null, signal: string | null) => void> = []

  // ── 请求管理 ──
  const pendingRequests = new Map<string, JsonlPendingRequest>()
  let requestId = 0

  // ── stdout JSONL reader ──
  let buf = ''
  proc.stdout!.on('data', (data: Buffer) => {
    buf += data.toString()
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''

    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const obj = JSON.parse(line)

        // 首个 JSON 行 = 就绪信号
        if (!isReady) {
          isReady = true
          clearTimeout(readyTimeout)
        }

        // Response to a pending request?
        if (obj.type === 'response' && obj.id && pendingRequests.has(obj.id)) {
          const pending = pendingRequests.get(obj.id)!
          pendingRequests.delete(obj.id)
          if (obj.success === false) {
            pending.reject(new Error(obj.error ?? 'RPC command failed'))
          } else {
            pending.resolve(obj)
          }
          continue
        }
        // Otherwise: event
        for (const listener of eventListeners) {
          try {
            listener(obj)
          } catch {
            /* don't break others */
          }
        }
      } catch {
        // skip non-JSON lines
      }
    }
  })

  // ── stderr passthrough ──
  proc.stderr!.on('data', (data: Buffer) => {
    process.stderr.write(data)
  })

  proc.on('exit', (code, signal) => {
    const err = new Error(`Pi CLI exited: code=${code}, signal=${signal}`)
    for (const [, pending] of pendingRequests) pending.reject(err)
    pendingRequests.clear()
    for (const l of exitListeners) l(code, signal)
  })

  proc.on('error', (err) => {
    for (const [, pending] of pendingRequests) pending.reject(err)
    pendingRequests.clear()
  })

  // ── public API ──
  const send = (command: Record<string, unknown>, timeoutMs = 30000): Promise<unknown> => {
    return new Promise((resolve, reject) => {
      const id = `req_${++requestId}`
      const fullCommand = { ...command, id }
      const line = `${JSON.stringify(fullCommand)}\n`

      const timeout = setTimeout(() => {
        pendingRequests.delete(id)
        reject(new Error(`Timeout waiting for ${command.type} response`))
      }, timeoutMs)

      pendingRequests.set(id, {
        resolve: (data) => {
          clearTimeout(timeout)
          resolve(data)
        },
        reject: (err) => {
          clearTimeout(timeout)
          reject(err)
        },
      })

      proc.stdin!.write(line)
    })
  }

  const sendFireAndForget = (command: Record<string, unknown>): void => {
    // 不等待响应的命令（如 abort —— Pi 可能只发事件不回响应）
    const id = `ff_${++requestId}`
    const fullCommand = { ...command, id }
    proc.stdin!.write(`${JSON.stringify(fullCommand)}\n`)
  }

  const onEvent = (listener: (event: unknown) => void): (() => void) => {
    eventListeners.push(listener)
    return () => {
      const idx = eventListeners.indexOf(listener)
      if (idx !== -1) eventListeners.splice(idx, 1)
    }
  }

  const onExit = (listener: (code: number | null, signal: string | null) => void): void => {
    exitListeners.push(listener)
  }

  const stop = async (): Promise<void> => {
    eventListeners.length = 0
    exitListeners.length = 0
    for (const [, pending] of pendingRequests) pending.reject(new Error('Process stopped'))
    pendingRequests.clear()
    proc.kill('SIGTERM')
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        proc.kill('SIGKILL')
        resolve()
      }, 1000)
      proc.on('exit', () => {
        clearTimeout(timeout)
        resolve()
      })
    })
  }

  return { proc, pid, send, sendFireAndForget, onEvent, onExit, stop, readyPromise }
}

// ─── 能力声明 ────────────────────────────────────────────────────────

const PI_CAPABILITIES: RuntimeCapabilities = {
  processIsolation: 'attach-pid',
  hardKill: true,
  resourceStats: true,
}

// ─── 模型解析 ────────────────────────────────────────────────────────

interface ResolvedPiModel {
  provider: string
  modelId: string
  extraEnv: Record<string, string>
}

// ─── PiRuntime ───────────────────────────────────────────────────────

export class PiRuntime implements IRuntime {
  readonly id = 'pi'
  readonly name = 'Pi'
  readonly capabilities = PI_CAPABILITIES

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    const modelInfo = this.resolveModel(opts.providerEnv)
    const cliPath = getPiCliPath()

    // 使用统一的 runtime env 构建（buildRuntimeEnv 做4件事）：
    // 1. 排除外层身份 env（防串扰）
    // 2. 注入 provider extra env
    // 3. 注入 BEECODEAI_AGENT_ID/TASK_ID
    // 4. PATH = prependBinDir() 注入 daemon/bin（git/gh/glab wrapper → git-command-guard）
    const runtimeEnv = buildRuntimeEnv({
      agentId: opts.agentId,
      taskId: opts.taskId,
      extra: modelInfo.extraEnv,
    })

    // 构建系统提示词
    const extraArgs: string[] = ['--no-session']
    if (opts.agentContext) {
      const systemPrompt = buildSystemPrompt(opts.agentContext)
      extraArgs.push('--append-system-prompt', systemPrompt)
    }

    // image-read-guard: 纯文本模型（DeepSeek）需要阻止 read 图片
    const imageGuardArgs = buildImageReadGuardExtensionArgs(modelInfo.modelId)
    if (imageGuardArgs.length > 0) {
      extraArgs.push(...imageGuardArgs)
      // Extension 通过环境变量 BEECODEAI_PI_NO_VISION 判断是否激活
      runtimeEnv.BEECODEAI_PI_NO_VISION = '1'
    }

    // daemon 自己 spawn Pi CLI
    const child = spawnPiCli({
      cliPath,
      cwd: opts.workdir,
      provider: modelInfo.provider,
      model: modelInfo.modelId,
      env: runtimeEnv,
      args: extraArgs,
    })

    // 等待就绪（首个 JSON 行 = Pi CLI RPC 已启动）
    try {
      await child.readyPromise
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`PiRuntime: Pi CLI failed to start: ${msg}`)
    }

    console.log(
      `[pi:runtime] spawned Pi CLI: sessionId=${opts.sessionId}, ` +
        `model=${modelInfo.provider}/${modelInfo.modelId}, ` +
        `pid=${child.pid}, workdir=${opts.workdir}`,
    )

    // 资源管控：spawn 后立即 attachPid（fail-closed）
    if (opts.resourceScope) {
      try {
        await opts.resourceScope.attachPid(child.pid)
        console.log(`[pi:runtime] attached pid=${child.pid} to session cgroup`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[pi:runtime] attachPid failed for pid=${child.pid}: ${msg}`)
        try {
          await child.stop()
        } catch {
          /* best-effort */
        }
        throw new Error(`PiRuntime: attachPid failed for pid=${child.pid}: ${msg}`)
      }
    }

    const sessionModelInfo = { provider: modelInfo.provider, modelId: modelInfo.modelId }
    const reminderState = createReplyReminderState()
    return new PiRuntimeSession(opts.sessionId, child, child.pid, sessionModelInfo, {
      taskId: opts.taskId,
      agentId: opts.agentId,
      reminderState,
    })
  }

  // ─── 模型解析 ────────────────────────────────────────────────────

  private resolveModel(env: Record<string, string>): ResolvedPiModel {
    // DeepSeek 路径
    const deepseekKey = env.DEEPSEEK_API_KEY
    if (deepseekKey) {
      const modelRaw = env.DEEPSEEK_MODEL
      if (!modelRaw) {
        throw new Error('DEEPSEEK_API_KEY is set but DEEPSEEK_MODEL is missing')
      }
      const parsed = parseModelWithContextWindow(modelRaw)
      const modelId = parsed?.clean ?? modelRaw
      const extraEnv: Record<string, string> = { DEEPSEEK_API_KEY: deepseekKey }
      if (env.DEEPSEEK_BASE_URL) extraEnv.DEEPSEEK_BASE_URL = env.DEEPSEEK_BASE_URL
      return { provider: 'deepseek', modelId, extraEnv }
    }

    // Anthropic 路径
    const anthropicKey = env.ANTHROPIC_AUTH_TOKEN
    if (anthropicKey) {
      const modelRaw = env.ANTHROPIC_MODEL
      if (!modelRaw) {
        throw new Error('ANTHROPIC_AUTH_TOKEN is set but ANTHROPIC_MODEL is missing')
      }
      const parsed = parseModelWithContextWindow(modelRaw)
      const modelId = parsed?.clean ?? modelRaw
      const extraEnv: Record<string, string> = {
        ANTHROPIC_API_KEY: anthropicKey,
        ANTHROPIC_AUTH_TOKEN: anthropicKey,
      }
      if (env.ANTHROPIC_BASE_URL) extraEnv.ANTHROPIC_BASE_URL = env.ANTHROPIC_BASE_URL
      return { provider: 'anthropic', modelId, extraEnv }
    }

    // OpenAI 路径
    const openaiKey = env.OPENAI_API_KEY
    if (openaiKey) {
      const modelRaw = env.OPENAI_MODEL
      if (!modelRaw) {
        throw new Error('OPENAI_API_KEY is set but OPENAI_MODEL is missing')
      }
      const parsed = parseModelWithContextWindow(modelRaw)
      const modelId = parsed?.clean ?? modelRaw
      const extraEnv: Record<string, string> = { OPENAI_API_KEY: openaiKey }
      if (env.OPENAI_BASE_URL) extraEnv.OPENAI_BASE_URL = env.OPENAI_BASE_URL
      return { provider: 'openai', modelId, extraEnv }
    }

    throw new Error(
      'No supported provider API key found in providerEnv. ' +
        'Set one of: DEEPSEEK_API_KEY, ANTHROPIC_AUTH_TOKEN, or OPENAI_API_KEY',
    )
  }
}
