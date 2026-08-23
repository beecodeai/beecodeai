import { existsSync, mkdirSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, win32 } from 'node:path'
import type { HookCallbackMatcher, Options } from '@tencent-ai/agent-sdk'
import { v7 } from 'uuid'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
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
    requirePersistedSession(config, config.runtimeSessionId)
  }
  const runtimeSessionId = config.runtimeSessionId ?? v7()
  return new CodeBuddyRuntimeSession({
    sessionId: config.sessionId,
    baseOptions,
    codebuddySessionId: runtimeSessionId,
    initialMode: config.runtimeSessionId ? 'resume' : 'new',
  })
}

/** Resolves the official native/npm install into the SDK's expected launch shape. */
function resolveCodeBuddyLaunch(
  executable: string,
  sessionDir: string,
): { path: string; executable?: string } {
  if (win32.isAbsolute(executable) && win32.extname(executable).toLowerCase() === '.cmd') {
    return {
      path: win32.join(
        win32.dirname(executable),
        'node_modules',
        '@tencent-ai',
        'codebuddy-code',
        'bin',
        'codebuddy',
      ),
      executable: 'node',
    }
  }
  if (!executable.startsWith('/')) throw new Error('CodeBuddy executable must be absolute')
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
  const alias = join(sessionDir, 'codebuddy.exe')
  try {
    unlinkSync(alias)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  symlinkSync(executable, alias)
  return { path: alias }
}

/** Rejects a missing CodeBuddy transcript before the SDK's resume path can hang. */
function requirePersistedSession(config: ResolvedWorkerConfig, runtimeSessionId: string): void {
  const configuredHome = config.runtimeEnv.CODEBUDDY_CONFIG_DIR?.trim()
  const codebuddyHome = configuredHome || join(homedir(), '.codebuddy')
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
