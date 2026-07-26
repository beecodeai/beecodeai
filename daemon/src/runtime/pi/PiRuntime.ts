/**
 * PiRuntime — IRuntime 的 Pi RPC 子进程实现
 *
 * 使用 Pi 官方 RpcClient spawn pi CLI（node dist/cli.js --mode rpc），JSONL over stdin/stdout。
 * RpcClient 是 Pi 官方 SDK（@earendil-works/pi-coding-agent），不自己造轮子。
 *
 * Pi CLI: node_modules/@earendil-works/pi-coding-agent/dist/cli.js --mode rpc
 */

import type { RuntimeCapabilities } from '../../resources/interface'
import { buildRuntimeEnv } from '../../services/runtime-env'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import { getPiCliPath, piSessionDir, type ResolvedPiModel, resolvePiModel } from './config'
import { buildImageReadGuardExtension } from './hooks'
import { PiRuntimeSession } from './PiRuntimeSession'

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
    return resolvePiModel(env)
  }
}
