import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import { InputInbox } from '../shared/input-inbox'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { ClaudeRuntimeSession } from './ClaudeRuntimeSession'
import { buildAgentSdkOptions } from './options'
import { stripClaudeProviderEnv } from './shared'

/** Loaded only after the managed Worker is attached and has received its bootstrap config. */
export async function createClaudeWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<ClaudeRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('Claude Worker start config is missing providerEnv')
  assertCompleteProtocolConfig(providerEnv)

  const runtimeSessionId = config.runtimeSessionId ?? config.sessionId
  const stderrMessages: string[] = []
  const options = await buildAgentSdkOptions(
    config.workdir,
    !!config.runtimeSessionId,
    undefined,
    { env: providerEnv },
    runtimeSessionId,
    config.agentId,
    config.taskId,
    {
      PreToolUse: [...buildImageReadGuardHooks(providerEnv)],
    },
    stripClaudeProviderEnv(config.runtimeEnv),
    config.systemPrompt,
  )
  const forwardStderr = options.stderr
  options.stderr = (data: string): void => {
    stderrMessages.push(data)
    forwardStderr?.(data)
  }

  const inbox = new InputInbox<SDKUserMessage>()
  let query: Query | undefined
  try {
    const sdk = await import('@anthropic-ai/claude-agent-sdk')
    query = sdk.query({ prompt: inbox, options })
    await query.initializationResult()
    return new ClaudeRuntimeSession({
      sessionId: config.sessionId,
      runtimeSessionId,
      query,
      inbox,
    })
  } catch (error) {
    inbox.close()
    const cleanupErrors: unknown[] = []
    if (query) {
      try {
        await query.return(undefined)
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError)
      }
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError([error, ...cleanupErrors], 'Claude Worker startup cleanup failed')
    }
    const reason = config.runtimeSessionId
      ? classifyResumeInvalid(error, stderrMessages, config.runtimeSessionId)
      : undefined
    if (reason) {
      throw new RuntimeWorkerResumeInvalidError(
        reason,
        `Claude session ${config.runtimeSessionId} is ${reason}`,
        error,
      )
    }
    throw error
  }
}

function assertCompleteProtocolConfig(env: Record<string, string>): void {
  const protocols = [
    ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL'],
    ['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_MODEL'],
  ] as const
  for (const keys of protocols) {
    const values = keys.map((key) => env[key])
    if (!values.some(Boolean)) continue
    const missingKey = keys.find((key) => !env[key]?.trim())
    if (missingKey) throw new Error(`${missingKey} is required for configured provider`)
  }
}

function classifyResumeInvalid(
  error: unknown,
  stderrMessages: string[],
  runtimeSessionId: string,
): 'not_found' | 'corrupt' | 'incompatible' | undefined {
  const message = [error instanceof Error ? error.message : String(error), ...stderrMessages].join(
    '\n',
  )
  const escaped = escapeRegExp(runtimeSessionId)
  if (
    new RegExp(`No conversation found with session ID:?\\s*${escaped}`, 'i').test(message) ||
    new RegExp(`Session(?:\\s+ID)?\\s+${escaped}\\s+(?:was\\s+)?not found`, 'i').test(message)
  ) {
    return 'not_found'
  }
  if (
    new RegExp(
      `(?:Session|Conversation)\\s+${escaped}\\s+(?:data\\s+)?(?:is\\s+)?corrupt`,
      'i',
    ).test(message)
  ) {
    return 'corrupt'
  }
  if (
    new RegExp(`(?:Session|Conversation)\\s+${escaped}\\s+(?:is\\s+)?incompatible`, 'i').test(
      message,
    )
  ) {
    return 'incompatible'
  }
  return undefined
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
