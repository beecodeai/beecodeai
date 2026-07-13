/**
 * GooseRuntime — IRuntime 的 Goose ACP 实现
 *
 * 每个 createSession() 独立 spawn goose acp 子进程，
 * 通过 ACP JSON-RPC over stdio 通信。
 *
 * Provider 通过环境变量注入子进程，整个 session 生命周期内不变。
 * canResume() 通过 DB runtime_session_id 判活（纯 DB 判断，不启动进程）。
 * resume 时通过 session/load 恢复已有 session（抑制回放，只接新 prompt）。
 */

import type { RuntimeCapabilities } from '../../resources/interface'
import { parseModelWithContextWindow } from '../../services/model-utils'
import { buildRuntimeEnv } from '../../services/runtime-env'
import { buildSystemPrompt } from '../../services/system-prompt'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../interface'
import type { GooseConfig } from './client-connection'
import { createGooseConnection } from './client-connection'
import { GooseRuntimeSession } from './GooseRuntimeSession'

export class GooseRuntime implements IRuntime {
  readonly id = 'goose'
  readonly name = 'Goose'
  // P2c: goose ACP 主进程 + terminal 子进程均通过 attachPid 接入 session cgroup。
  readonly capabilities: RuntimeCapabilities = {
    processIsolation: 'attach-pid',
    hardKill: true,
    resourceStats: true,
  }

  async getVersion(): Promise<string | undefined> {
    try {
      const { exec } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execAsync = promisify(exec)
      const { stdout } = await execAsync('goose --version')
      return stdout.trim()
    } catch {
      return undefined
    }
  }

  async createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
    // 1. 从 providerEnv 提取配置
    const config = mapProviderEnv(options.providerEnv)

    // 使用统一的 env 构建，排除外层身份变量，注入正确身份
    const runtimeEnv = buildRuntimeEnv({
      agentId: options.agentId,
      taskId: options.taskId,
      extra: config.env,
    })
    config.env = runtimeEnv

    // 2. 创建 ACP 连接（透传 resourceScope：主进程 + terminal 子进程接入 cgroup）
    const { conn, proc, terminalManager, onUpdate } = await createGooseConnection(
      config,
      options.workdir,
      options.resourceScope,
    )

    // 3. 新建或恢复 session（失败时确保清理子进程）
    let extSessionId: string
    try {
      if (options.extSessionId && options.isResume) {
        // Resume: 通过 session/load 恢复已有 session
        await conn.loadSession({
          sessionId: options.extSessionId,
          cwd: options.workdir,
          mcpServers: [],
        })
        extSessionId = options.extSessionId
      } else {
        // New: 创建新 session
        const session = await conn.newSession({
          cwd: options.workdir,
          mcpServers: [],
        })
        extSessionId = session.sessionId
        if (!extSessionId) {
          throw new Error('GooseRuntime: session/new returned no sessionId')
        }
      }
    } catch (err) {
      proc.kill()
      throw err
    }

    // 注入系统提示词（Goose ACP 扩展方法：_goose/unstable/session/system-prompt/set）
    if (options.agentContext) {
      const systemPrompt = buildSystemPrompt(options.agentContext)
      try {
        await conn.extMethod('_goose/unstable/session/system-prompt/set', {
          sessionId: extSessionId,
          mode: 'append',
          key: 'beecodeai',
          text: systemPrompt,
        })
      } catch (err) {
        proc.kill()
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(
          `GooseRuntime: failed to set system prompt. Ensure goose >= 1.41.0 is installed. ${msg}`,
        )
      }
    }

    return new GooseRuntimeSession({
      sessionId: options.sessionId,
      extSessionId,
      conn,
      proc,
      terminalManager,
      onUpdate,
    })
  }

  async canResume(daemonSessionId: string, _workdir: string): Promise<boolean> {
    try {
      const { getDatabase } = await import('../../db/database')
      const { getSession } = await import('../../db/sessions')
      const db = getDatabase()
      const sessionRow = getSession(db, daemonSessionId)
      if (!sessionRow?.runtime_session_id) return false
      if (sessionRow.ended_reason === 'abandoned') return false
      return true
    } catch {
      return false
    }
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────

/**
 * 从 beecodeai 的 providerEnv 映射到 Goose 的 provider/model/env 配置。
 *
 * 与 OpenCode 的 resolveProviderModelInfo() 保持一致的判断逻辑：
 *   1. ANTHROPIC_AUTH_TOKEN → anthropic provider
 *   2. OPENAI_API_KEY → openai provider
 */
export function mapProviderEnv(providerEnv: Record<string, string>): GooseConfig {
  // Anthropic 路径
  const anthropicKey = providerEnv.ANTHROPIC_AUTH_TOKEN?.trim()
  if (anthropicKey) {
    const modelRaw = providerEnv.ANTHROPIC_MODEL
    if (!modelRaw) throw new Error('GooseRuntime: ANTHROPIC_MODEL is required')
    const parsed = parseModelWithContextWindow(modelRaw)
    if (!parsed) throw new Error('GooseRuntime: failed to parse ANTHROPIC_MODEL')

    const env: Record<string, string> = {
      ANTHROPIC_API_KEY: anthropicKey,
    }
    const baseURL = providerEnv.ANTHROPIC_BASE_URL?.trim()
    if (baseURL) {
      env.ANTHROPIC_HOST = baseURL
    }

    return {
      provider: 'anthropic',
      model: parsed.clean,
      env,
    }
  }

  // OpenAI 路径
  const openaiKey = providerEnv.OPENAI_API_KEY?.trim()
  if (openaiKey) {
    const modelRaw = providerEnv.OPENAI_MODEL
    if (!modelRaw) throw new Error('GooseRuntime: OPENAI_MODEL is required')
    const parsed = parseModelWithContextWindow(modelRaw)
    if (!parsed) throw new Error('GooseRuntime: failed to parse OPENAI_MODEL')

    const env: Record<string, string> = {
      OPENAI_API_KEY: openaiKey,
    }
    const baseURL = providerEnv.OPENAI_BASE_URL?.trim()
    if (baseURL) {
      env.OPENAI_HOST = baseURL
    }

    return {
      provider: 'openai',
      model: parsed.clean,
      env,
    }
  }

  throw new Error(
    'GooseRuntime: no valid provider config found. Set ANTHROPIC_AUTH_TOKEN or OPENAI_API_KEY in provider env.',
  )
}
