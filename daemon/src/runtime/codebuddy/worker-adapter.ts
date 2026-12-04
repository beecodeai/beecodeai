import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { Effort, Options } from '@tencent-ai/agent-sdk'
import { v7 } from 'uuid'
import { codebuddySessionSkillDirs } from '../../services/agent-skill-dirs'
import { sessionLeadingBinDir } from '../../services/session-environment'
import { resolveCodeBuddyAutoCompactWindow } from '../compaction-capability'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { CodeBuddyRuntimeSession } from './CodeBuddyRuntimeSession'
import { applyCodeBuddyIdentityEnvironment } from './context'
import { resolveCodeBuddyLaunch } from './launch'
import { resolveCodeBuddyEnv, stripCodeBuddyProviderEnv } from './shared'

/** CodeBuddy SDK Options.effort 的合法取值，与 runtime 能力声明的候选一致。 */
const CODEBUDDY_REASONING_EFFORTS = new Set<Effort>([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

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
  const reasoningEffort = resolveReasoningEffort(config.reasoningEffort)
  if (!config.codebuddyIdentityEnv)
    throw new Error('CodeBuddy Worker start config is missing codebuddyIdentityEnv')
  const runtimeEnv = applyCodeBuddyIdentityEnvironment(
    stripCodeBuddyProviderEnv(config.runtimeEnv),
    config.codebuddyIdentityEnv,
  )
  // 技能主目录以 ~/.agents/skills 为唯一来源；CodeBuddy 用它支持的技能根参数追加，不写它的配置目录。
  // 该参数未公开文档，验收锁一条“加载生效”的实测；失效时切文档化的 --plugin-dir 桥接。
  const sessionSkillDirs = codebuddySessionSkillDirs(runtimeEnv)
  if (sessionSkillDirs) runtimeEnv.CODEBUDDY_SESSION_SKILL_DIRS = sessionSkillDirs
  // CodeBuddy 的 Bash/PowerShell 工具先 source 登录 shell 快照，快照里的 export PATH
  // 会把 Worker PATH 的首位挤掉；官方 seam 是 CODEBUDDY_SHELL_PREPEND_PATH，它在快照
  // 之后把该目录放到 PATH 最前，beecodeai 才会命中当前会话的 guard wrapper。
  runtimeEnv.CODEBUDDY_SHELL_PREPEND_PATH = sessionLeadingBinDir({
    wrappersDir: config.wrappersDir,
    cliBinDir: config.cliBinDir,
  })
  // 上下文压缩：CodeBuddy 的 autoCompactWindow 是"有效窗口"，引擎默认在它的 70%
  // 触发压缩。产品按模型窗口的百分比配置触发点，因此要除掉 70% 换算回有效窗口。
  // 不使用 CLAUDE_AUTOCOMPACT_PCT_OVERRIDE / CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE：
  // 引擎只认 autoCompactWindow，按百分比覆盖的变量不在其配置合同内。
  const compactionPercent = config.contextCompactionPercent
  const compactionWindow = config.contextWindow
  if (compactionPercent != null && compactionWindow !== undefined && compactionWindow > 0) {
    runtimeEnv.CODEBUDDY_AUTO_COMPACT_WINDOW = String(
      resolveCodeBuddyAutoCompactWindow(compactionWindow, compactionPercent),
    )
  }
  if (!config.runtimeExecutable)
    throw new Error('CodeBuddy Worker start config is missing runtimeExecutable')
  const launch = resolveCodeBuddyLaunch(config.runtimeExecutable, config.runtimeNodeExecutable)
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
    hooks: {},
    includePartialMessages: false,
    ...(reasoningEffort ? { effort: reasoningEffort } : {}),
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
    ...(config.contextWindow ? { contextWindow: config.contextWindow } : {}),
    contextCompactionPercent: config.contextCompactionPercent,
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

/** Maps the daemon-resolved reasoning effort onto the SDK's Effort union. */
function resolveReasoningEffort(value: string | undefined): Effort | undefined {
  if (value === undefined) return undefined
  if (!CODEBUDDY_REASONING_EFFORTS.has(value as Effort)) {
    throw new Error(
      `CodeBuddy Worker start config has unsupported reasoningEffort: ${value}` +
        ` (expected one of ${[...CODEBUDDY_REASONING_EFFORTS].join(', ')})`,
    )
  }
  return value as Effort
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
