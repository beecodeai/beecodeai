import { randomUUID } from 'node:crypto'
import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { parseModelWithContextWindow } from '../../services/model-utils'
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

  const runtimeSessionId = config.runtimeSessionId ?? randomUUID()
  // WorkerStartConfig.contextWindow 在 ManagedRuntime 里带了 200K 兜底，不能区分
  // 「模型声明」和「引擎默认」；会话详情要显示模型声明的窗口，所以从原始模型名取。
  const declaredContextWindow = parseModelWithContextWindow(
    providerEnv.ANTHROPIC_MODEL,
  )?.contextWindow
  const stderrMessages: string[] = []
  const options = await buildAgentSdkOptions(
    config.workdir,
    !!config.runtimeSessionId,
    undefined,
    { env: providerEnv, ...(config.reasoningEffort ? { effort: config.reasoningEffort } : {}) },
    runtimeSessionId,
    config.agentId,
    config.taskId,
    {},
    stripClaudeProviderEnv(config.runtimeEnv),
    config.systemPrompt,
    {
      contextCompactionPercent: config.contextCompactionPercent,
      contextWindow: config.contextWindow,
    },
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
      declaredContextWindow,
      query,
      inbox,
      recreateQuery: async () => {
        const replacementInbox = new InputInbox<SDKUserMessage>()
        let replacementQuery: Query | undefined
        try {
          replacementQuery = sdk.query({
            prompt: replacementInbox,
            options: {
              ...options,
              resume: runtimeSessionId,
              sessionId: undefined,
            },
          })
          await replacementQuery.initializationResult()
          return { query: replacementQuery, inbox: replacementInbox }
        } catch (replacementError) {
          replacementInbox.close()
          if (!replacementQuery) throw replacementError
          try {
            await replacementQuery.return(undefined)
          } catch (cleanupError) {
            throw new AggregateError(
              [replacementError, cleanupError],
              'Claude Query recreation cleanup failed',
            )
          }
          throw replacementError
        }
      },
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
  // Builtin mode: no product provider config; Claude Code uses its own login
  // (~/.claude) through settingSources. Only a configured provider is validated.
  if (Object.keys(env).length === 0) return
  if (Object.keys(env).some((key) => key.startsWith('OPENAI_'))) {
    throw new Error('Claude Runtime does not support OpenAI-compatible provider config')
  }
  const keys = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'] as const
  const missingKey = keys.find((key) => !env[key]?.trim())
  if (missingKey) throw new Error(`${missingKey} is required for configured provider`)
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
