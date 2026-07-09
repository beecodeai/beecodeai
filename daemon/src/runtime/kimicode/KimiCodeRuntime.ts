/**
 * KimiCodeRuntime — IRuntime 的 Kimi Code SDK 实现
 *
 * 通过 @botiverse/kimi-code-sdk 进程内 SDK 驱动 Kimi Code 引擎。
 *
 * 配置方式：通过 KIMI_MODEL_* 环境变量纯内存注入（不写 config.toml），
 * SDK 的 applyEnvModelConfig 在构造 harness 时同步读取 env。
 *
 * Provider：复用 daemon 已有的 ANTHROPIC_AUTH_TOKEN / OPENAI_API_KEY / KIMI_API_KEY，
 * 桥接到 KIMI_MODEL_PROVIDER_TYPE / KIMI_MODEL_API_KEY / KIMI_MODEL_NAME。
 *
 * Harness：per-session（避免不同 API key 互相覆盖）。
 * canResume：listSessions() 匹配（创建时 id 已对齐）。
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { parseModelWithContextWindow } from '../../services/model-utils'
import { buildSystemPrompt } from '../../services/system-prompt'
import {
  DEFAULT_RUNTIME_CAPABILITIES,
  type IRuntime,
  type IRuntimeSession,
  type RuntimeSessionOptions,
} from '../interface'
import type { KimiHarness, KimiSession } from './KimiCodeRuntimeSession'
import { KimiCodeRuntimeSession } from './KimiCodeRuntimeSession'

export class KimiCodeRuntime implements IRuntime {
  readonly id = 'kimicode'
  readonly name = 'Kimi Code'
  readonly capabilities = DEFAULT_RUNTIME_CAPABILITIES

  async createSession(opts: RuntimeSessionOptions): Promise<IRuntimeSession> {
    const env = opts.providerEnv
    const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.OPENAI_API_KEY || env.KIMI_API_KEY
    if (!apiKey) {
      throw new Error(
        'KimiCodeRuntime: no API key found in provider env ' +
          '(need ANTHROPIC_AUTH_TOKEN, OPENAI_API_KEY, or KIMI_API_KEY)',
      )
    }

    // dynamic import 隔离 zod v4
    // 注意：必须先 await import，再设 env + 构造 harness，确保"设 env →
    // createKimiHarness"在同一同步段（JS 单线程保证并发安全）。
    const { createKimiHarness } = await import('@botiverse/kimi-code-sdk')

    // 桥接 daemon provider env → Kimi SDK env（同一同步段，无 await）
    if (env.ANTHROPIC_AUTH_TOKEN) {
      process.env.KIMI_MODEL_PROVIDER_TYPE = 'anthropic'
      process.env.KIMI_MODEL_API_KEY = env.ANTHROPIC_AUTH_TOKEN
      process.env.KIMI_MODEL_BASE_URL = env.ANTHROPIC_BASE_URL || ''
      const parsed = parseModelWithContextWindow(env.ANTHROPIC_MODEL)
      process.env.KIMI_MODEL_NAME = parsed?.clean || env.ANTHROPIC_MODEL || ''
    } else if (env.OPENAI_API_KEY) {
      process.env.KIMI_MODEL_PROVIDER_TYPE = 'openai'
      process.env.KIMI_MODEL_API_KEY = env.OPENAI_API_KEY
      process.env.KIMI_MODEL_BASE_URL = env.OPENAI_BASE_URL || ''
      const parsed = parseModelWithContextWindow(env.OPENAI_MODEL)
      process.env.KIMI_MODEL_NAME = parsed?.clean || env.OPENAI_MODEL || ''
    } else {
      // fallback: 原生 Kimi provider
      process.env.KIMI_MODEL_PROVIDER_TYPE = 'kimi'
      process.env.KIMI_MODEL_API_KEY = env.KIMI_API_KEY
      process.env.KIMI_MODEL_BASE_URL = env.KIMI_BASE_URL || ''
      const parsed = parseModelWithContextWindow(env.KIMI_MODEL)
      process.env.KIMI_MODEL_NAME = parsed?.clean || env.KIMI_MODEL || 'kimi-for-coding'
    }

    // 构造 harness（同步读 KIMI_MODEL_* 入内存 config）
    let harness: ReturnType<typeof createKimiHarness>
    try {
      harness = createKimiHarness({})
    } catch (e) {
      console.error('[KimiCodeRuntime] createKimiHarness failed:', e)
      throw new Error(`KimiCode harness creation failed: ${(e as Error).message}`)
    }

    // 不传 model：KIMI_MODEL_* 环境变量已通过 applyEnvModelConfig 注入
    // config.models.__kimi_env_model__（内含 KIMI_MODEL_NAME 作为 API 侧模型名）。
    // 显式传 model 会导致 SDK 按 model alias 查找 config.models（找不到则报错
    // "Model xxx is not configured in config.toml"）。

    // resume 分支：daemon 重启后 session 已在磁盘存在，必须走 resumeSession
    // 恢复（SDK 字段名是 `id`，非 `sessionId`）。若 resume 失败（如 session 文件
    // 损坏），fallback 到 createSession 保活（丢历史），与 CodeBuddyRuntime 一致。
    let session: unknown
    if (opts.isResume) {
      try {
        session = await harness.resumeSession({ id: opts.sessionId })
      } catch (err) {
        console.warn(
          `KimiCodeRuntime: resumeSession failed (sessionId=${opts.sessionId}), ` +
            `fallback to createSession:`,
          err,
        )
        session = await harness.createSession({
          id: opts.sessionId, // daemon sessionId = Kimi session id（canResume 对齐）
          workDir: opts.workdir,
          permission: 'yolo',
        })
      }
    } else {
      session = await harness.createSession({
        id: opts.sessionId, // daemon sessionId = Kimi session id（canResume 对齐）
        workDir: opts.workdir,
        permission: 'yolo',
      })
    }

    const modelName = process.env.KIMI_MODEL_NAME || 'kimi-for-coding'

    // 注入 BeecodeAI system prompt，让 kimi agent 知道使用
    // beecodeai comment create CLI 回复任务评论（对齐其他 runtime）。
    const systemPrompt = opts.agentContext ? buildSystemPrompt(opts.agentContext) : undefined
    const input = systemPrompt ? prependAgentInitMessage(opts.input, systemPrompt) : opts.input

    return new KimiCodeRuntimeSession({
      sessionId: opts.sessionId,
      harness: harness as unknown as KimiHarness,
      session: session as unknown as KimiSession,
      input,
      model: modelName,
    })
  }

  async canResume(sessionId: string, workdir: string): Promise<boolean> {
    try {
      const { createKimiHarness } = await import('@botiverse/kimi-code-sdk')
      const harness = createKimiHarness({})
      // 用 workDir 缩小结果集（SDK listSessions 支持 { workDir } 过滤），
      // 避免列出全部 session 再过滤。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sessions = (await harness.listSessions({ workDir: workdir })) as unknown as Array<{
        id: string
      }>
      await harness.close()
      return sessions.some((s) => s.id === sessionId)
    } catch {
      return false
    }
  }
}

// ─── helpers ────────────────────────────────────────────────────────

/**
 * 在 input stream 前 prepend 一条包含系统提示的 user message。
 * 对齐其他 runtime 注入 buildSystemPrompt 的行为。
 */
async function* prependAgentInitMessage(
  input: AsyncIterable<SDKUserMessage>,
  systemPrompt: string,
): AsyncIterable<SDKUserMessage> {
  yield {
    type: 'user',
    message: {
      role: 'user',
      content: systemPrompt,
    },
    parent_tool_use_id: null,
  } as SDKUserMessage
  yield* input
}
