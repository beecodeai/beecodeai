import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, win32 } from 'node:path'
import type { Query, SDKUserMessage as QwenSDKUserMessage } from '@qwen-code/sdk'
import { v4 } from 'uuid'
import { resolveProviderModelInfo } from '../../services/model-utils'
import { resolveSessionStartupProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import { InputInbox } from '../shared/input-inbox'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { QwenCodeRuntimeSession } from './QwenCodeRuntimeSession'

const STARTUP_CLOSE_TIMEOUT_MS = 500

function resolveQwenSdkExecutable(executable: string): string {
  if (!['.bat', '.cmd'].includes(win32.extname(executable).toLowerCase())) return executable
  const entrypoint = win32.join(
    win32.dirname(executable),
    'node_modules',
    '@qwen-code',
    'qwen-code',
    'cli-entry.js',
  )
  return `node:${entrypoint}`
}

function assertCompleteProtocolConfig(env: Record<string, string>): void {
  const protocols = [
    ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'],
    ['OPENAI_BASE_URL', 'OPENAI_API_KEY'],
  ] as const
  for (const keys of protocols) {
    const values = keys.map((key) => env[key])
    if (!values.some(Boolean)) continue
    const missingKey = keys.find((key) => !env[key]?.trim())
    if (missingKey) throw new Error(`${missingKey} is required for configured provider`)
  }
}

/** Loaded only after the managed Worker is attached and has received its bootstrap config. */
export async function createQwenWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<QwenCodeRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('Qwen Worker start config is missing providerEnv')
  assertCompleteProtocolConfig(providerEnv)
  const effort = resolveQwenReasoningEffort(config.reasoningEffort)

  const info = resolveProviderModelInfo(providerEnv)
  const product = await resolveSessionStartupProduct('qwen')
  if (!product) {
    throw new Error('Qwen Code is unavailable: qwen is not installed or could not be started')
  }
  // Builtin mode (no provider) must not force --auth-type: the CLI flag wins over
  // the engine's own ~/.qwen/settings.json, so Qwen has to read its own auth config.
  const authType = providerEnv.ANTHROPIC_AUTH_TOKEN
    ? 'anthropic'
    : providerEnv.OPENAI_API_KEY
      ? 'openai'
      : undefined
  const env = {
    ...stripRuntimeProviderEnv(config.runtimeEnv),
    ...providerEnv,
  }
  if (authType === 'anthropic' && env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY) {
    env.ANTHROPIC_API_KEY = env.ANTHROPIC_AUTH_TOKEN
  }
  // 上下文压缩：Qwen 只认 context.autoCompactThreshold（触发分数，0-1），且系统级
  // settings 是合并时优先级最高的一层。这里把机器级 settings 合并进任务私有文件，
  // 用 QWEN_CODE_SYSTEM_SETTINGS_PATH 只影响本次会话的 CLI 进程，不动全局配置。
  const settings =
    config.contextCompactionPercent != null
      ? materializeQwenSystemSettings(
          config,
          config.contextCompactionPercent,
          info?.parsed?.contextWindow,
          env,
        )
      : undefined
  const childEnv = settings
    ? {
        ...env,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: settings.settingsPath,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: settings.defaultsPath,
      }
    : env

  const inbox = new InputInbox<QwenSDKUserMessage>()
  const stderrMessages: string[] = []
  let rejectStartupExit!: (error: Error) => void
  const startupExit = new Promise<never>((_resolve, reject) => {
    rejectStartupExit = reject
  })
  const stderr = (message: string): void => {
    stderrMessages.push(message)
    if (isProcessExitSignal(message)) {
      rejectStartupExit(new Error(message.trim()))
    }
    for (const line of message.replace(/\n$/, '').split('\n')) {
      if (line && !line.includes('[DEBUG]')) {
        console.error(`[qwencode:stderr session=${config.sessionId}] ${line}`)
      }
    }
  }

  let q: Query | undefined
  try {
    const { query } = await import('@qwen-code/sdk')
    q = query({
      prompt: inbox,
      options: {
        cwd: config.workdir,
        pathToQwenExecutable: resolveQwenSdkExecutable(product.executable),
        model: info?.modelID,
        ...(authType ? { authType } : {}),
        ...(effort === undefined ? {} : { effort }),
        env: childEnv,
        systemPrompt: config.systemPrompt
          ? { type: 'preset', preset: 'qwen_code', append: config.systemPrompt }
          : undefined,
        permissionMode: 'yolo',
        includePartialMessages: false,
        ...(config.runtimeSessionId
          ? { resume: config.runtimeSessionId, sessionId: undefined }
          : { sessionId: v4(), resume: undefined }),
        stderr,
        logLevel: 'debug',
        excludeTools: ['ask_user_question', 'exit_plan_mode'],
      },
    })
    await Promise.race([q.initialized, startupExit])
    return new QwenCodeRuntimeSession({
      sessionId: config.sessionId,
      runtimeSessionId: q.getSessionId(),
      query: q,
      inbox,
    })
  } catch (error) {
    inbox.close()
    settings?.cleanup()
    const missingResume =
      config.runtimeSessionId &&
      hasExactMissingSessionSignal(stderrMessages, config.runtimeSessionId)
    const errors: unknown[] = []
    if (q) {
      try {
        await closeAfterStartupFailure(q)
      } catch (closeError) {
        // The real SDK can leave close() pending after the CLI has already exited
        // for a missing resume. The Worker process boundary is the final cleanup
        // owner, so this one bounded timeout must not hide the exact not-found signal.
        if (!(missingResume && closeError instanceof QwenStartupCloseTimeoutError)) {
          errors.push(closeError)
        }
      }
    }
    if (errors.length > 0) {
      throw new AggregateError([error, ...errors], 'Qwen Worker startup cleanup failed')
    }
    if (config.runtimeSessionId && missingResume) {
      throw new RuntimeWorkerResumeInvalidError(
        'not_found',
        `Qwen session ${config.runtimeSessionId} was not found`,
        error,
      )
    }
    throw error
  }
}

function isProcessExitSignal(message: string): boolean {
  return (
    message.includes('[ERROR] [ProcessTransport] CLI process exited') ||
    message.includes('[ERROR] [ProcessTransport] CLI process terminated') ||
    message.includes('[ERROR] [ProcessTransport] CLI process error')
  )
}

class QwenStartupCloseTimeoutError extends Error {
  constructor() {
    super(`Qwen SDK startup cleanup timed out after ${STARTUP_CLOSE_TIMEOUT_MS}ms`)
    this.name = 'QwenStartupCloseTimeoutError'
  }
}

async function closeAfterStartupFailure(query: Query): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      query.close(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new QwenStartupCloseTimeoutError()),
          STARTUP_CLOSE_TIMEOUT_MS,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function hasExactMissingSessionSignal(messages: string[], runtimeSessionId: string): boolean {
  const signal =
    `No saved session found with ID ${runtimeSessionId}. ` +
    'Run `qwen --resume` without an ID to choose from existing sessions.'
  return messages.some((message) => message.includes(signal))
}

type QwenReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Qwen SDK 只接受这五档推理强度；daemon 侧候选与它一致。 */
const QWEN_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

interface QwenSystemSettingsOverride {
  /** 本次会话专用的系统级 settings 文件。 */
  settingsPath: string
  /** 原机器级 system-defaults.json 路径（覆盖系统 settings 路径后仍要保留）。 */
  defaultsPath: string
  cleanup(): void
}

/** Qwen 的 settings 允许 JSONC 注释（SDK 用 strip-json-comments 读取），合并前先剥掉。 */
function stripJsonComments(source: string): string {
  let result = ''
  let inString = false
  let inLineComment = false
  let inBlockComment = false
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    const next = source[index + 1]
    if (inLineComment) {
      if (char === '\n') {
        inLineComment = false
        result += char
      } else {
        result += ' '
      }
      continue
    }
    if (inBlockComment) {
      if (char === '*' && next === '/') {
        inBlockComment = false
        result += '  '
        index += 1
      } else {
        result += char === '\n' ? '\n' : ' '
      }
      continue
    }
    if (inString) {
      result += char
      if (char === '\\' && next !== undefined) {
        result += next
        index += 1
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      result += char
      continue
    }
    if (char === '/' && next === '/') {
      inLineComment = true
      result += '  '
      index += 1
      continue
    }
    if (char === '/' && next === '*') {
      inBlockComment = true
      result += '  '
      index += 1
      continue
    }
    result += char
  }
  return result
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveQwenReasoningEffort(value: string | undefined): QwenReasoningEffort | undefined {
  if (value === undefined) return undefined
  if (!QWEN_REASONING_EFFORTS.has(value)) {
    throw new Error(
      `Qwen Worker start config has unsupported reasoningEffort: ${value}` +
        ` (expected one of ${[...QWEN_REASONING_EFFORTS].join(', ')})`,
    )
  }
  return value as QwenReasoningEffort
}

/** 与 Qwen SDK 的 getSystemSettingsPath() 缺省值保持一致。 */
function defaultQwenSystemSettingsPath(): string {
  if (process.platform === 'darwin') {
    return '/Library/Application Support/QwenCode/settings.json'
  }
  if (process.platform === 'win32') {
    return 'C:\\ProgramData\\qwen-code\\settings.json'
  }
  return '/etc/qwen-code/settings.json'
}

function readQwenSystemSettings(path: string): Record<string, unknown> {
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch {
    // 机器级 settings 不存在或不可读：从空对象开始，与 Qwen 自身缺省一致。
    return {}
  }
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(source))
    return isRecord(parsed) ? parsed : {}
  } catch {
    // 无法解析时 Qwen 自己也会把该层当空处理；保留原文件不动，仅本次会话忽略。
    console.warn(`[qwencode] cannot parse Qwen system settings at ${path}; ignoring it`)
    return {}
  }
}

/**
 * 物化本次会话的系统级 settings：合并机器级配置后写入
 * - context.autoCompactThreshold = percent / 100（Qwen 的触发分数，0-1）
 * - model.generationConfig.contextWindowSize = 模型名 [1m]/[700k] 声明的窗口
 *
 * 文件放在任务私有目录（message store 同区），进程退出即删除；不读取也不修改
 * 全局 ~/.qwen/settings.json 或机器级 settings。
 */
function materializeQwenSystemSettings(
  config: ResolvedWorkerConfig,
  percent: number,
  contextWindow: number | undefined,
  env: Record<string, string>,
): QwenSystemSettingsOverride {
  const configuredSettingsPath = env.QWEN_CODE_SYSTEM_SETTINGS_PATH?.trim()
  const sourcePath = configuredSettingsPath || defaultQwenSystemSettingsPath()
  // 覆盖系统 settings 路径会把 system-defaults 的查找目录一起挪走；显式固定回
  // 原目录，保证机器级默认值仍然生效。
  const defaultsPath =
    env.QWEN_CODE_SYSTEM_DEFAULTS_PATH?.trim() || join(dirname(sourcePath), 'system-defaults.json')
  const existing = readQwenSystemSettings(sourcePath)
  const context = isRecord(existing.context) ? existing.context : {}
  const model = isRecord(existing.model) ? existing.model : {}
  const generationConfig = isRecord(model.generationConfig) ? model.generationConfig : {}
  const directory = join(
    dirname(config.messageStorePath),
    `qwen-system-settings-${config.sessionId}`,
  )
  const settingsPath = join(directory, 'settings.json')
  const merged = {
    ...existing,
    ...(contextWindow !== undefined && contextWindow > 0
      ? {
          model: {
            ...model,
            generationConfig: { ...generationConfig, contextWindowSize: contextWindow },
          },
        }
      : {}),
    context: { ...context, autoCompactThreshold: percent / 100 },
  }
  const removeSettingsDirectory = (): void => {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch (error) {
      console.warn(
        `[qwencode] failed to remove per-session system settings ${directory}:`,
        String(error),
      )
    }
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // 先删后建：writeFileSync 的 mode 只在新建文件时生效，重开的会话目录也要是 0600。
  rmSync(settingsPath, { force: true })
  try {
    writeFileSync(settingsPath, `${JSON.stringify(merged, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  } catch (error) {
    removeSettingsDirectory()
    throw error
  }

  const onExit = (): void => {
    removeSettingsDirectory()
  }
  const cleanup = (): void => {
    process.off('exit', onExit)
    removeSettingsDirectory()
  }
  // Worker 一 Session 一进程：进程退出即删；任务目录清理只作为最后的兜底。
  process.once('exit', onExit)
  return { settingsPath, defaultsPath, cleanup }
}
