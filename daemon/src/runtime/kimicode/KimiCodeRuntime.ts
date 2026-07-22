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

import { parseModelWithContextWindow } from '../../services/model-utils'
import { buildSystemPrompt } from '../../services/system-prompt'
import { taskRoot } from '../../services/task-paths'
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

    if (env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_BASE_URL?.trim()) {
      throw new Error('KimiCodeRuntime: ANTHROPIC_BASE_URL is required in provider env')
    }
    if (env.OPENAI_API_KEY && !env.OPENAI_BASE_URL?.trim()) {
      throw new Error('KimiCodeRuntime: OPENAI_BASE_URL is required in provider env')
    }

    // dynamic import 隔离 zod v4
    // 注意：必须先 await import，再设 env + 构造 harness，确保"设 env →
    // createKimiHarness"在同一同步段（JS 单线程保证并发安全）。
    const { createKimiHarness } = await import('@botiverse/kimi-code-sdk')

    // 注入 beecodeai 上下文 env（agent 身份信息）
    // KimiCode 使用进程内 SDK，需要通过 process.env 传递身份信息
    // 排除外层身份变量，注入正确身份
    delete process.env.BEECODEAI_AGENT_ID
    delete process.env.BEECODEAI_TASK_ID
    if (opts.agentId) process.env.BEECODEAI_AGENT_ID = opts.agentId
    if (opts.taskId) process.env.BEECODEAI_TASK_ID = opts.taskId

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

    // 不显式传 model：KIMI_MODEL_* 环境变量已通过 applyEnvModelConfig 注入
    // config.models.__kimi_env_model__（内含 KIMI_MODEL_NAME 作为 API 侧模型名）。
    // env 注入方式与 SDK applyEnvModelConfig 耦合更紧，但避免了 model alias
    // 查找依赖 config.toml 的风险（早期 SDK 版本传 model 会报
    // "Model xxx is not configured in config.toml"；SDK 0.22.1 起不再报错，
    // 但 env 注入仍是更简洁的路径）。

    // SAFETY: 通过 harness 内部 rpc.core.getKaos() 获取 SDK Kaos 实例，
    // 使用 withEnv 注入 per-session BEECODEAI_TASK_DIR，不污染 process.env。
    // KimiHarness.rpc 在 SDK 类型声明中标记为 private，JS 运行时是普通字段。
    // getKaos 返回 SDK 内部缓存的 LocalKaos 实例（惰性创建、全局复用）。
    const rawRpc = (harness as unknown as Record<string, unknown>).rpc as {
      core: { getKaos(): Promise<{ withEnv(env: Record<string, string>): unknown }> }
    }
    const baseKaos = await rawRpc.core.getKaos()
    // biome-ignore lint/suspicious/noExplicitAny: Kaos 类型未从 SDK 导出，any 是唯一可行的中间类型
    const sessionKaos: any = opts.taskId
      ? baseKaos.withEnv({ BEECODEAI_TASK_DIR: taskRoot(opts.taskId) })
      : baseKaos

    // resume 分支：daemon 重启后 session 已在磁盘存在，必须走 resumeSession
    // 恢复（SDK 字段名是 `id`，非 `sessionId`）。若 resume 失败（如 session 文件
    // 损坏），fallback 到 createSession 保活（丢历史），与 CodeBuddyRuntime 一致。
    let session: unknown
    if (opts.isResume) {
      try {
        session = await harness.resumeSession({
          id: opts.runtimeSessionId ?? opts.sessionId,
          kaos: sessionKaos,
        })
      } catch (err) {
        console.warn(
          `KimiCodeRuntime: resumeSession failed (sessionId=${opts.sessionId}), ` +
            `fallback to createSession:`,
          err,
        )
        session = await harness.createSession({
          id: opts.runtimeSessionId ?? opts.sessionId,
          workDir: opts.workdir,
          permission: 'yolo',
          kaos: sessionKaos,
        })
      }
    } else {
      session = await harness.createSession({
        id: opts.runtimeSessionId ?? opts.sessionId,
        workDir: opts.workdir,
        permission: 'yolo',
        kaos: sessionKaos,
      })
    }

    return new KimiCodeRuntimeSession({
      sessionId: opts.sessionId,
      harness: harness as unknown as KimiHarness,
      session: session as unknown as KimiSession,
      systemPrompt: opts.agentContext ? buildSystemPrompt(opts.agentContext) : undefined,
    })
  }

  async getVersion(): Promise<string | undefined> {
    try {
      const { readFile } = await import('node:fs/promises')
      const { dirname } = await import('node:path')
      const { fileURLToPath } = await import('node:url')
      const sdkEntry = import.meta.resolve('@botiverse/kimi-code-sdk')
      // SDK 入口在 dist/ 子目录，package.json 在包根
      const sdkDir = dirname(fileURLToPath(sdkEntry))
      const pkgPath = `${dirname(sdkDir)}/package.json`
      const content = await readFile(pkgPath, 'utf-8')
      return (JSON.parse(content) as { version: string }).version
    } catch {
      return undefined
    }
  }

  async canResume(runtimeSessionId: string, workdir: string): Promise<boolean> {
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
      return sessions.some((s) => s.id === runtimeSessionId)
    } catch {
      return false
    }
  }
}
