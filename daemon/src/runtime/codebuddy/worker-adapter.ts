import type { HookCallbackMatcher, Options } from '@tencent-ai/agent-sdk'
import { buildImageReadGuardHooks } from '../../services/image-read-guard'
import { buildBeecodeaiContextEnv, prependBinDir } from '../../services/session-path'
import type { WorkerStartConfig } from '../worker/worker-protocol'
import { CodeBuddyRuntimeSession } from './CodeBuddyRuntimeSession'
import { resolveCodeBuddyEnv } from './shared'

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

/** Loaded only after the managed Worker has joined its session cgroup and accepted `/start`. */
export async function createCodeBuddyWorkerSession(
  config: WorkerStartConfig,
): Promise<CodeBuddyRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('CodeBuddy Worker start config is missing providerEnv')
  const { apiKey, baseUrl, cleanModel } = resolveCodeBuddyEnv(providerEnv)
  const isBuiltin = !apiKey && !baseUrl
  const runtimeEnv = {
    ...config.runtimeEnv,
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
  const runtimeSessionId = config.runtimeSessionId ?? config.sessionId
  return new CodeBuddyRuntimeSession({
    sessionId: config.sessionId,
    baseOptions,
    codebuddySessionId: runtimeSessionId,
    initialMode: config.runtimeSessionId ? 'resume' : 'new',
  })
}
