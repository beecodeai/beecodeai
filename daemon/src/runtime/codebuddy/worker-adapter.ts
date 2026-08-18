import { mkdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  type HookCallbackMatcher,
  type Options,
  type Query,
  query as sdkQuery,
} from '@tencent-ai/agent-sdk'
import { v7 } from 'uuid'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import { resolveExternalProduct } from '../external-product'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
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
  config: ResolvedWorkerConfig,
): Promise<CodeBuddyRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('CodeBuddy Worker start config is missing providerEnv')
  const { apiKey, baseUrl, cleanModel } = resolveCodeBuddyEnv(providerEnv)
  const isBuiltin = !apiKey && !baseUrl
  const runtimeEnv = {
    ...stripCodeBuddyProviderEnv(config.runtimeEnv),
  }
  const product = await resolveExternalProduct('codebuddy')
  if (!product) {
    throw new Error('CodeBuddy is unavailable: codebuddy is not installed or could not be started')
  }
  if (!config.sessionDir) throw new Error('CodeBuddy Worker start config is missing sessionDir')
  const executable = createCodeBuddyExecutableAlias(product.executable, config.sessionDir)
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
    pathToCodebuddyCode: executable,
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
  const runtimeSessionId = config.runtimeSessionId ?? v7()
  return new CodeBuddyRuntimeSession({
    sessionId: config.sessionId,
    baseOptions,
    codebuddySessionId: runtimeSessionId,
    initialMode: config.runtimeSessionId ? 'resume' : 'new',
  })
}

/**
 * CodeBuddy SDK 0.3.x treats a Linux ELF path as a JavaScript entrypoint unless
 * its path ends in `.exe`. The alias keeps the user's discovered executable as
 * the target while forcing the SDK's direct-execute branch; the parent daemon
 * removes the session directory during every Worker cleanup path.
 */
function createCodeBuddyExecutableAlias(executable: string, sessionDir: string): string {
  if (!executable.startsWith('/')) throw new Error('CodeBuddy executable must be absolute')
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
  const alias = join(sessionDir, 'codebuddy.exe')
  try {
    unlinkSync(alias)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  symlinkSync(executable, alias)
  return alias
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
