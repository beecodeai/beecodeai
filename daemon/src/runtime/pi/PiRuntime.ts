/**
 * PiRuntime — IRuntime 的 Pi RPC 子进程实现
 *
 * 使用 Pi 官方 RpcClient spawn pi CLI（node dist/cli.js --mode rpc），JSONL over stdin/stdout。
 * RpcClient 是 Pi 官方 SDK（@earendil-works/pi-coding-agent），不自己造轮子。
 *
 * Pi CLI: node_modules/@earendil-works/pi-coding-agent/dist/cli.js --mode rpc
 */

import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RuntimeCapabilities } from '../../resources/interface'
import { parseModelWithContextWindow } from '../../services/model-utils'
import { buildRuntimeEnv } from '../../services/runtime-env'
import { buildSystemPrompt } from '../../services/system-prompt'
import { taskSessionsDir } from '../../services/task-paths'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { buildImageReadGuardExtension } from './hooks'
import { PiRuntimeSession } from './PiRuntimeSession'

// ─── Pi CLI 路径 ────────────────────────────────────────────────────

function getPiCliPath(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url))
  const daemonRoot = join(currentDir, '..', '..', '..')
  return join(daemonRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js')
}

// ─── RpcClient 类型（动态 import，CJS 兼容） ─────────────────────────

interface PiRpcClient {
  process: { pid: number } | null
  start(): Promise<void>
  stop(): Promise<void>
  onEvent(listener: (event: unknown) => void): () => void
  prompt(message: string): Promise<void>
  steer(message: string): Promise<void>
  abort(): Promise<void>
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

  async getVersion(): Promise<string | undefined> {
    try {
      const { exec } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execAsync = promisify(exec)
      const { stdout } = await execAsync('pi --version')
      return stdout.trim() || undefined
    } catch {
      return undefined
    }
  }

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    const modelInfo = this.resolveModel(opts.providerEnv)
    const cliPath = getPiCliPath()

    // buildRuntimeEnv: 身份隔离 + provider extra + BEECODEAI_* + prependBinDir
    const runtimeEnv = buildRuntimeEnv({
      agentId: opts.agentId,
      taskId: opts.taskId,
      extra: modelInfo.extraEnv,
    })

    // CLI args
    const runtimeSessionId = opts.runtimeSessionId ?? opts.sessionId
    const extraArgs: string[] = [
      '--session-id',
      runtimeSessionId,
      '--session-dir',
      piSessionDir(opts.taskId),
    ]
    if (opts.agentContext) {
      extraArgs.push('--append-system-prompt', buildSystemPrompt(opts.agentContext))
    }

    // image-read-guard extension
    const imageGuard = buildImageReadGuardExtension(modelInfo.modelId)
    if (imageGuard.args.length > 0) {
      extraArgs.push(...imageGuard.args)
      Object.assign(runtimeEnv, imageGuard.env)
    }

    // 使用 Pi 官方 RpcClient（不自己造轮子）
    const { RpcClient } = await import('@earendil-works/pi-coding-agent')
    const rpcClient = new RpcClient({
      cliPath,
      cwd: opts.workdir,
      provider: modelInfo.provider,
      model: modelInfo.modelId,
      env: runtimeEnv,
      args: extraArgs,
    }) as unknown as PiRpcClient

    await rpcClient.start()

    const pid = rpcClient.process?.pid
    if (pid == null) {
      try {
        await rpcClient.stop()
      } catch {
        /* best-effort */
      }
      throw new Error('PiRuntime: RpcClient started but no pid')
    }

    console.log(
      `[pi:runtime] spawned Pi CLI: sessionId=${opts.sessionId}, ` +
        `model=${modelInfo.provider}/${modelInfo.modelId}, ` +
        `pid=${pid}, workdir=${opts.workdir}`,
    )

    // attachPid（fail-closed）
    if (opts.resourceScope) {
      try {
        await opts.resourceScope.attachPid(pid)
        console.log(`[pi:runtime] attached pid=${pid} to session cgroup`)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[pi:runtime] attachPid failed for pid=${pid}: ${msg}`)
        try {
          await rpcClient.stop()
        } catch {
          /* best-effort */
        }
        throw new Error(`PiRuntime: attachPid failed for pid=${pid}: ${msg}`)
      }
    }

    const sessionModelInfo = { provider: modelInfo.provider, modelId: modelInfo.modelId }
    return new PiRuntimeSession(
      opts.sessionId,
      rpcClient,
      pid,
      sessionModelInfo,
      imageGuard,
      runtimeSessionId,
    )
  }

  async canResume(runtimeSessionId: string, workdir: string, taskId?: string): Promise<boolean> {
    if (!taskId) return false
    const { SessionManager } = await import('@earendil-works/pi-coding-agent')
    const sessions = await SessionManager.list(workdir, piSessionDir(taskId))
    return sessions.some((session) => session.id === runtimeSessionId)
  }

  private resolveModel(env: Record<string, string>): ResolvedPiModel {
    const isDeepseekModel = (id: string) => id.toLowerCase().includes('deepseek')

    // ANTHROPIC_AUTH_TOKEN — deepseek 模型 → Pi deepseek provider
    if (env.ANTHROPIC_AUTH_TOKEN) {
      const modelRaw = env.ANTHROPIC_MODEL
      if (!modelRaw) throw new Error('ANTHROPIC_AUTH_TOKEN is set but ANTHROPIC_MODEL is missing')
      if (!env.ANTHROPIC_BASE_URL?.trim()) throw new Error('ANTHROPIC_BASE_URL is required')
      const parsed = parseModelWithContextWindow(modelRaw)
      const modelId = parsed?.clean ?? modelRaw
      if (isDeepseekModel(modelId)) {
        const extraEnv: Record<string, string> = { DEEPSEEK_API_KEY: env.ANTHROPIC_AUTH_TOKEN }
        if (env.ANTHROPIC_BASE_URL) extraEnv.DEEPSEEK_BASE_URL = env.ANTHROPIC_BASE_URL
        return { provider: 'deepseek', modelId, extraEnv }
      }
      const extraEnv: Record<string, string> = { ANTHROPIC_API_KEY: env.ANTHROPIC_AUTH_TOKEN }
      if (env.ANTHROPIC_BASE_URL) extraEnv.ANTHROPIC_BASE_URL = env.ANTHROPIC_BASE_URL
      return { provider: 'anthropic', modelId, extraEnv }
    }

    // OPENAI_API_KEY — deepseek 模型 → Pi deepseek provider
    if (env.OPENAI_API_KEY) {
      const modelRaw = env.OPENAI_MODEL
      if (!modelRaw) throw new Error('OPENAI_API_KEY is set but OPENAI_MODEL is missing')
      if (!env.OPENAI_BASE_URL?.trim()) throw new Error('OPENAI_BASE_URL is required')
      const parsed = parseModelWithContextWindow(modelRaw)
      const modelId = parsed?.clean ?? modelRaw
      if (isDeepseekModel(modelId)) {
        const extraEnv: Record<string, string> = { DEEPSEEK_API_KEY: env.OPENAI_API_KEY }
        if (env.OPENAI_BASE_URL) extraEnv.DEEPSEEK_BASE_URL = env.OPENAI_BASE_URL
        return { provider: 'deepseek', modelId, extraEnv }
      }
      const extraEnv: Record<string, string> = { OPENAI_API_KEY: env.OPENAI_API_KEY }
      if (env.OPENAI_BASE_URL) extraEnv.OPENAI_BASE_URL = env.OPENAI_BASE_URL
      return { provider: 'openai', modelId, extraEnv }
    }

    throw new Error(
      'No supported provider API key found. Set ANTHROPIC_AUTH_TOKEN or OPENAI_API_KEY',
    )
  }
}

function piSessionDir(taskId: string): string {
  return `${taskSessionsDir(taskId)}/pi`
}
