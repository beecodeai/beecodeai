import { randomUUID } from 'node:crypto'
import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { InputInbox } from '../shared/input-inbox'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { ClaudeRuntimeSession } from './ClaudeRuntimeSession'
import { buildAgentSdkOptions } from './options'
import { resolveClaudeEngineModel, stripClaudeProviderEnv } from './shared'

/** Loaded only after the managed Worker is attached and has received its bootstrap config. */
export async function createClaudeWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<ClaudeRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('Claude Worker start config is missing providerEnv')
  assertCompleteProtocolConfig(providerEnv)

  const runtimeSessionId = config.runtimeSessionId ?? randomUUID()
  // 会话详情的窗口要和引擎真正认可的窗口一致：Claude Code 只认 1M 声明（[1m]），
  // 其他后缀对引擎无效，不能把产品声明的数字显示成上下文窗口。
  const engineContextWindow = resolveClaudeEngineModel(providerEnv.ANTHROPIC_MODEL).contextWindow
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
      engineContextWindow,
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
