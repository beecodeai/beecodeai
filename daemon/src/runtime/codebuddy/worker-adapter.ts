import {
  type HookCallbackMatcher,
  type Options,
  type Query,
  query as sdkQuery,
} from '@tencent-ai/agent-sdk'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import { buildBeecodeaiContextEnv, prependBinDir } from '../../services/session-path'
import { RuntimeWorkerResumeInvalidError, type WorkerStartConfig } from '../worker/worker-protocol'
import { CodeBuddyRuntimeSession } from './CodeBuddyRuntimeSession'
import { resolveCodeBuddyEnv, stripCodeBuddyProviderEnv } from './shared'

const CODEBUDDY_DISABLED_TOOLS = [
  'EnterPlanMode',
  'ExitPlanMode',
  'EnterWorktree',
  'LeaveWorktree',
  'AskUserQuestion',
  'WebFetch',
  'WebSearch',
  'ImageGen',
  'ImageEdit',
  'VideoGen',
  'WeChatReply',
  'WeComReply',
  'ComputerUse',
  'Workflow',
]

/** Loaded only after the managed Worker is attached and has received its bootstrap config. */
export async function createCodeBuddyWorkerSession(
  config: WorkerStartConfig,
): Promise<CodeBuddyRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('CodeBuddy Worker start config is missing providerEnv')
  const { apiKey, baseUrl, cleanModel } = resolveCodeBuddyEnv(providerEnv)
  const isBuiltin = !apiKey && !baseUrl
  const runtimeEnv = {
    ...stripCodeBuddyProviderEnv(config.runtimeEnv),
    PATH: config.runtimeEnv.PATH || prependBinDir(),
    WORKBUDDY_EXTRA_PATHS: config.runtimeEnv.WORKBUDDY_EXTRA_PATHS || prependBinDir(''),
    ...buildBeecodeaiContextEnv({ agentId: config.agentId, taskId: config.taskId }),
  }
  const extraArgs: Options['extraArgs'] = isBuiltin
    ? undefined
    : {
        settings: JSON.stringify({
          env: {
            ...runtimeEnv,
            CODEBUDDY_API_KEY: apiKey,
            CODEBUDDY_BASE_URL: baseUrl,
          },
        }),
      }
  const baseOptions: Options = {
    model: cleanModel || undefined,
    cwd: config.workdir,
    permissionMode: 'bypassPermissions',
    disallowedTools: CODEBUDDY_DISABLED_TOOLS,
    maxTurns: 500,
    systemPrompt: config.systemPrompt ? { append: config.systemPrompt } : undefined,
    env: runtimeEnv,
    settingSources: ['user', 'project', 'local'],
    extraArgs,
    hooks: {
      PreToolUse: [...buildImageReadGuardHooks(providerEnv)] as unknown as HookCallbackMatcher[],
    },
    includePartialMessages: false,
    stderr: (data: string): void => {
      const text = data.endsWith('\n') ? data.slice(0, -1) : data
      for (const line of text.split('\n')) {
        if (line) console.error(`[sdk:stderr session=${config.sessionId}] ${line}`)
      }
    },
  }
  if (config.runtimeSessionId) {
    await verifyResumableSession(config.runtimeSessionId, baseOptions)
  }
  const runtimeSessionId = config.runtimeSessionId ?? config.sessionId
  return new CodeBuddyRuntimeSession({
    sessionId: config.sessionId,
    baseOptions,
    codebuddySessionId: runtimeSessionId,
    initialMode: config.runtimeSessionId ? 'resume' : 'new',
  })
}

/** Validates a persisted session before startupResult reports an ID to the Daemon. */
async function verifyResumableSession(
  runtimeSessionId: string,
  baseOptions: Options,
): Promise<void> {
  const options = { ...baseOptions, resume: runtimeSessionId }
  delete (options as Record<string, unknown>).sessionId
  // A non-empty placeholder makes initialize() set hasPrompt=true, but we never iterate or
  // send it, so this validates resume without replaying history or producing user-visible data.
  const query = sdkQuery({ prompt: 'CodeBuddy resume preflight', options })
  try {
    await query.connect()
  } catch (error) {
    const reason = classifyResumeInvalid(error, runtimeSessionId)
    try {
      await closeQuery(query)
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'CodeBuddy resume preflight cleanup failed')
    }
    if (reason) {
      throw new RuntimeWorkerResumeInvalidError(
        reason,
        `CodeBuddy session ${runtimeSessionId} is ${reason}`,
        error,
      )
    }
    throw error
  }
  await closeQuery(query)
}

function classifyResumeInvalid(
  error: unknown,
  runtimeSessionId: string,
): 'not_found' | 'corrupt' | 'incompatible' | undefined {
  const message = error instanceof Error ? error.message : String(error)
  if (
    new RegExp(
      `(?:session|conversation)\\s+${escapeRegExp(runtimeSessionId)}\\s+(?:was\\s+)?not found`,
      'i',
    ).test(message)
  )
    return 'not_found'
  if (/session (?:data )?(?:is )?corrupt/i.test(message)) return 'corrupt'
  if (/session .*incompatible|incompatible .*session/i.test(message)) return 'incompatible'
  return undefined
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function closeQuery(query: Query): Promise<void> {
  const q = query as unknown as {
    return?: () => Promise<unknown>
    cleanup?: () => void | Promise<void>
    transport?: { close?: () => void | Promise<void> }
  }
  const errors: unknown[] = []
  try {
    await q.return?.()
  } catch (error) {
    errors.push(error)
  }
  try {
    if (q.cleanup) await q.cleanup()
    else await q.transport?.close?.()
  } catch (error) {
    errors.push(error)
    try {
      await q.transport?.close?.()
    } catch (transportError) {
      errors.push(transportError)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'CodeBuddy Query cleanup failed')
}
