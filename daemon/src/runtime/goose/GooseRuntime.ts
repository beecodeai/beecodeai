/**
 * GooseRuntime — IRuntime 的 Goose ACP 实现
 *
 * 每个 createSession() 独立 spawn goose acp 子进程，
 * 通过 ACP JSON-RPC over stdio 通信。
 *
 * Provider 通过环境变量注入子进程，整个 session 生命周期内不变。
 * canResume() 通过 session/load 判活。
 * resume 时通过 session/load 恢复已有 session（抑制回放，只接新 prompt）。
 */

import type { RuntimeCapabilities } from '../../resources/interface'
import { parseModelWithContextWindow } from '../../services/model-utils'
import { prependBinDir } from '../../services/session-path'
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

  async createSession(options: RuntimeSessionOptions): Promise<IRuntimeSession> {
    // 1. 从 providerEnv 提取配置
    const config = mapProviderEnv(options.providerEnv)

    // 注入 beecodeai 上下文 env（与 CodexRuntime 对齐）
    if (options.agentId) {
      config.env.BEECODEAI_AGENT_ID = options.agentId
    }
    config.env.BEECODEAI_TASK_ID = options.taskId
    if (process.env.PORT) config.env.BEECODEAI_PORT = process.env.PORT
    config.env.PATH = prependBinDir(config.env.PATH ?? process.env.PATH)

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
      input: options.input,
      onUpdate,
    })
  }

  async canResume(daemonSessionId: string, workdir: string): Promise<boolean> {
    try {
      const { getDatabase } = await import('../../db/database')
      const { getSession } = await import('../../db/sessions')
      const db = getDatabase()
      const extSessionId = getSession(db, daemonSessionId)?.runtime_session_id
      if (!extSessionId) return false

      // 尝试 loadSession 判活
      const { conn, proc } = await createGooseConnection(
        { provider: '', model: '', env: {} },
        workdir,
      )
      try {
        await conn.loadSession({
          sessionId: extSessionId,
          cwd: workdir,
          mcpServers: [],
        })
        return true
      } catch {
        return false
      } finally {
        proc.kill()
      }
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
