import { win32 } from 'node:path'
import type { Query, SDKUserMessage as QwenSDKUserMessage } from '@qwen-code/sdk'
import { v4 } from 'uuid'
import { resolveProviderModelInfo } from '../../services/model-utils'
import { resolveExternalProduct } from '../external-product'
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

  const info = resolveProviderModelInfo(providerEnv)
  const product = await resolveExternalProduct('qwen')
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
        env,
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
