import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { HookCallbackMatcher, Options } from '@tencent-ai/agent-sdk'
import { v7 } from 'uuid'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { CodeBuddyRuntimeSession } from './CodeBuddyRuntimeSession'
import { applyCodeBuddyIdentityEnvironment } from './context'
import { resolveCodeBuddyLaunch } from './launch'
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
  if (!config.codebuddyIdentityEnv)
    throw new Error('CodeBuddy Worker start config is missing codebuddyIdentityEnv')
  const runtimeEnv = applyCodeBuddyIdentityEnvironment(
    stripCodeBuddyProviderEnv(config.runtimeEnv),
    config.codebuddyIdentityEnv,
  )
  if (!config.runtimeExecutable)
    throw new Error('CodeBuddy Worker start config is missing runtimeExecutable')
  if (!config.sessionDir) throw new Error('CodeBuddy Worker start config is missing sessionDir')
  const launch = resolveCodeBuddyLaunch(config.runtimeExecutable, config.sessionDir)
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
    pathToCodebuddyCode: launch.path,
    ...(launch.executable ? { executable: launch.executable } : {}),
    cwd: config.workdir,
    permissionMode: 'bypassPermissions',
    disallowedTools: CODEBUDDY_DISABLED_TOOLS,
    maxTurns: 500,
    systemPrompt: config.systemPrompt ? { append: config.systemPrompt } : undefined,
    env: runtimeEnv,
    settingSources: ['user', 'project'],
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
    requirePersistedSession(config, runtimeEnv, config.runtimeSessionId)
  }
  const runtimeSessionId = config.runtimeSessionId ?? v7()
  const session = new CodeBuddyRuntimeSession({
    sessionId: config.sessionId,
    baseOptions,
    codebuddySessionId: runtimeSessionId,
    initialMode: config.runtimeSessionId ? 'resume' : 'new',
  })
  // Keep the long-lived CodeBuddy CLI inside the Worker's startup lifecycle. Besides
  // surfacing launch failures before the first prompt is accepted, this makes command
  // descendants distinguishable from the persistent Runtime process during interrupt.
  try {
    await session.connect()
  } catch (error) {
    await session.close().catch(() => undefined)
    throw error
  }
  return session
}

/** Rejects a missing CodeBuddy transcript before the SDK's resume path can hang. */
function requirePersistedSession(
  config: ResolvedWorkerConfig,
  runtimeEnv: Readonly<Record<string, string>>,
  runtimeSessionId: string,
): void {
  const configuredHome = runtimeEnv.CODEBUDDY_CONFIG_DIR?.trim()
  const identityHome = (
    process.platform === 'win32'
      ? runtimeEnv.USERPROFILE ||
        (runtimeEnv.HOMEDRIVE && runtimeEnv.HOMEPATH
          ? `${runtimeEnv.HOMEDRIVE}${runtimeEnv.HOMEPATH}`
          : runtimeEnv.HOME)
      : runtimeEnv.HOME || runtimeEnv.USERPROFILE
  )?.trim()
  if (!configuredHome && !identityHome) {
    throw new RuntimeWorkerResumeInvalidError(
      'not_found',
      'CodeBuddy identity config directory was not found',
    )
  }
  const codebuddyHome = configuredHome || join(identityHome!, '.codebuddy')
  const projectDir = realpathSync(config.workdir)
    .replace(/[/\\:]/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .replace(/-+/g, '-')
  const transcript = join(codebuddyHome, 'projects', projectDir, `${runtimeSessionId}.jsonl`)
  if (!existsSync(transcript)) {
    throw new RuntimeWorkerResumeInvalidError(
      'not_found',
      `CodeBuddy session ${runtimeSessionId} was not found`,
    )
  }
}
