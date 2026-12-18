import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { getBeecodeaiDir } from '../../env-config'
import { buildSystemPrompt } from '../../services/system-prompt'
import { taskPiSessionsDir, taskSessionsDir } from '../../services/task-paths'
import { resolveCodeBuddyIdentity } from '../codebuddy/context'
import { materializeDeepSeekHarnessLaunch } from '../deepseekharness/config'
import { resolveSessionStartupProduct } from '../external-product'
import type { IRuntimeSession } from '../interface'
import type { ManagedRuntimeType } from '../managed-runtime-manifest'
import { resolvePiModel } from '../pi/config'
import type { CreateRuntimeWorkerSessionOptions } from './runtime-worker-factory'
import type { ResolvedWorkerConfig, WorkerStartConfig } from './worker-protocol'

/**
 * Runtime 接缝：Runtime 特有行为收敛到各自的 definition，共享 Worker 层零 Runtime 分支。
 *
 * 合同（task 603 L2 定稿，随代码维护）：
 * - `buildStartConfig` 只负责该 Runtime 的启动字段与私有临时文件清理；`load(config)` 在 Worker 侧
 *   动态加载 adapter（SDK import 留在 load 边界内，host 读取 registry 不评估 Runtime SDK）。
 * - 一 Session 一 Worker 进程：`close()` 完成、消息 flush 后 Worker 进程必须退出；adapter 无法自然
 *   退出时由 host 在 close 后统一终止，不为单个 Runtime 开豁免。
 * - Runtime/Worker 启动的全部进程必须处于通用 Worker host 的 ownership boundary 内，可由 host 统一
 *   interrupt / kill / close / reap；cgroup / PGID / Job Object 是 host 平台实现细节，不是 adapter 合同。
 * - `providerEnv`（opaque env 袋）与 `modelProviderId` 由调用方按 Runtime 需要提供，缺失时结构化失败。
 */
export interface ManagedRuntimeWorkerDefinition {
  readonly runtimeType: ManagedRuntimeType
  buildStartConfig(
    options: CreateRuntimeWorkerSessionOptions,
    messageStorePath: string,
    context: WorkerDefinitionContext,
  ): WorkerStartConfig | Promise<WorkerStartConfig>
  cleanPrivateFiles?(config: WorkerStartConfig): Promise<void>
  load(config: ResolvedWorkerConfig): Promise<IRuntimeSession>
  readonly providerEnvLabel?: string
}

export interface WorkerDefinitionContext {
  readonly serverUrl: string
  readonly daemonUrl: string
  readonly cliBinDir: string
  readonly wrappersDir: string
  readonly workerInstanceId: string
  readonly resolvedEnv: Readonly<Record<string, string>>
  readonly codexCatalogDir?: string
}

type WorkerAdapterLoader = (config: ResolvedWorkerConfig) => Promise<IRuntimeSession>

function baseConfig(
  runtimeType: ManagedRuntimeType,
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
  context: WorkerDefinitionContext,
  extra: Partial<WorkerStartConfig> = {},
): WorkerStartConfig {
  return {
    runtimeType,
    sessionId: options.sessionId,
    workerInstanceId: context.workerInstanceId,
    taskId: options.taskId,
    agentId: options.agentId,
    serverUrl: context.serverUrl,
    computerToken: options.computerToken,
    daemonUrl: context.daemonUrl,
    cliBinDir: context.cliBinDir,
    wrappersDir: context.wrappersDir,
    workdir: options.workdir,
    messageStorePath,
    providerEnv: options.providerEnv,
    ...(options.modelApi ? { modelApi: options.modelApi } : {}),
    ...(options.originalBaseUrl ? { originalBaseUrl: options.originalBaseUrl } : {}),
    ...(options.builtinModel ? { builtinModel: options.builtinModel } : {}),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.contextWindow ? { contextWindow: options.contextWindow } : {}),
    ...(options.contextCompactionPercent !== undefined
      ? { contextCompactionPercent: options.contextCompactionPercent }
      : {}),
    ...(options.context ? { systemPrompt: buildSystemPrompt() } : {}),
    ...(options.runtimeSessionId ? { runtimeSessionId: options.runtimeSessionId } : {}),
    ...extra,
  }
}

function define(
  runtimeType: ManagedRuntimeType,
  build: ManagedRuntimeWorkerDefinition['buildStartConfig'],
  load: WorkerAdapterLoader,
  options: {
    providerEnvLabel?: string
    cleanPrivateFiles?: (config: WorkerStartConfig) => Promise<void>
  } = {},
): ManagedRuntimeWorkerDefinition {
  return { runtimeType, buildStartConfig: build, load, ...options }
}

const noPrivateFileCleanup = async (_config: WorkerStartConfig): Promise<void> => undefined

const loadPi: WorkerAdapterLoader = async (config) => {
  const { createPiWorkerSession } = await import('../pi/worker-adapter')
  return createPiWorkerSession(config)
}
const loadGoose: WorkerAdapterLoader = async (config) => {
  const { createGooseWorkerSession } = await import('../goose/worker-adapter')
  return createGooseWorkerSession(config)
}
const loadAntigravity: WorkerAdapterLoader = async (config) => {
  const { createAntigravityWorkerSession } = await import('../antigravity/worker-adapter')
  return createAntigravityWorkerSession(config)
}
const loadKimi: WorkerAdapterLoader = async (config) => {
  const { createKimiWorkerSession } = await import('../kimicode/worker-adapter')
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('Kimi Worker start config is missing providerEnv')
  return createKimiWorkerSession({ ...config, providerEnv })
}
const loadDeepSeekHarness: WorkerAdapterLoader = async (config) => {
  const { createDeepSeekHarnessWorkerSession } = await import('../deepseekharness/worker-adapter')
  return createDeepSeekHarnessWorkerSession(config)
}
const loadMimo: WorkerAdapterLoader = async (config) => {
  const { createMimoWorkerSession } = await import('../mimo/worker-adapter')
  return createMimoWorkerSession(config)
}
const loadQwen: WorkerAdapterLoader = async (config) => {
  const { createQwenWorkerSession } = await import('../qwencode/worker-adapter')
  return createQwenWorkerSession(config)
}
const loadCodeBuddy: WorkerAdapterLoader = async (config) => {
  const { createCodeBuddyWorkerSession } = await import('../codebuddy/worker-adapter')
  return createCodeBuddyWorkerSession(config)
}
const loadClaude: WorkerAdapterLoader = async (config) => {
  const { createClaudeWorkerSession } = await import('../claude/worker-adapter')
  return createClaudeWorkerSession(config)
}
const loadCodex: WorkerAdapterLoader = async (config) => {
  const { createCodexWorkerSession } = await import('../codex/worker-adapter')
  return createCodexWorkerSession(config)
}
const loadOpenCode: WorkerAdapterLoader = async (config) => {
  const { createOpenCodeWorkerSession } = await import('../opencode/worker-adapter')
  return createOpenCodeWorkerSession(config)
}

function buildPi(
  options: CreateRuntimeWorkerSessionOptions,
  messageStorePath: string,
  context: WorkerDefinitionContext,
): WorkerStartConfig {
  // PI 的 models.json / settings.json 是本次会话的产品注入，留任务目录随任务清理。
  // 会话 JSONL 是引擎原生数据，放 session-stores（与消息库同任务生命周期）：
  // 任务关闭回收任务目录不影响 resume，关闭满保留期时随任务会话存储一起删除。
  const piAgentDir = join(taskSessionsDir(options.taskId), `pi-agent-${options.sessionId}`)
  const piSessionsRoot = taskPiSessionsDir(options.taskId)
  const providerEnv = options.providerEnv ?? {}
  const hasProvider = Boolean(providerEnv.ANTHROPIC_AUTH_TOKEN || providerEnv.OPENAI_API_KEY)
  // 代码模式是 Pi 私有启动开关：DSH 的 toolsMode 在 daemon 侧物化成自己的 patch，
  // Worker 只能靠这个字段知道要显式加载内置 codemode 扩展。
  const piExtras = {
    piAgentDir,
    piSessionsRoot,
    ...(options.toolsMode === 'codemode' ? { piCodemode: true } : {}),
  }
  let config: WorkerStartConfig
  if (!hasProvider) {
    // Builtin: pi reads its own config/login from the user's default agent dir;
    // session files still go to the product session store (piSessionsRoot).
    config = baseConfig('pi', options, messageStorePath, context, piExtras)
  } else {
    const model = resolvePiModel(providerEnv)
    config = baseConfig('pi', options, messageStorePath, context, {
      provider: model.provider,
      modelId: model.modelId,
      // models.json 必须声明协议。调用方没给 modelApi 时按 provider 推导：anthropic
      // provider 配 openai-completions 会把 /chat/completions 打到 Anthropic 端点（404）。
      modelApi:
        options.modelApi ?? (model.provider === 'anthropic' ? 'anthropic.messages' : 'openai.chat'),
      providerEnv: model.extraEnv,
      ...piExtras,
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    })
  }
  // pi 的 --append-system-prompt 走文件路径：46KB 提示词超 Windows 32K 命令行上限，
  // 且在 Worker 里落盘会撞上 BEECODEAI_DIR 缺失，必须在 daemon 侧物化。
  if (!config.systemPrompt) return config
  return { ...config, systemPromptFile: materializeSystemPromptFile(config.systemPrompt) }
}

function buildKimi(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
) {
  return baseConfig('kimicode', options, path, context)
}
async function buildDeepSeekHarness(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
): Promise<WorkerStartConfig> {
  // codemode 是 Pi 的模式；Server 按 runtime 白名单拒绝，不应走到这里。
  if (options.toolsMode === 'codemode')
    throw new Error('DeepSeek Harness does not support the codemode tools mode')
  if (options.modelApi === 'google.generative-ai')
    throw new Error('DeepSeek Harness does not support the google.generative-ai protocol')
  const config = baseConfig('deepseekharness', options, path, context)
  const launch = await materializeDeepSeekHarnessLaunch({
    taskId: options.taskId,
    sessionId: options.sessionId,
    workerInstanceId: context.workerInstanceId,
    workdir: options.workdir,
    systemPrompt: config.systemPrompt ?? '',
    providerEnv: options.providerEnv,
    modelApi: options.modelApi,
    ...(options.originalBaseUrl === undefined ? {} : { originalBaseUrl: options.originalBaseUrl }),
    ...(options.toolsMode === undefined ? {} : { toolsMode: options.toolsMode }),
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
    contextCompactionPercent: options.contextCompactionPercent ?? null,
  })
  return {
    ...config,
    deepseekHarnessDir: launch.directory,
    deepseekHarnessPatch: launch.patchPath,
  }
}
function buildGoose(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
) {
  return baseConfig('goose', options, path, context)
}
function buildAntigravity(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
) {
  return baseConfig('antigravity', options, path, context)
}
function buildQwen(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
) {
  return baseConfig('qwencode', options, path, context)
}
async function buildCodeBuddy(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
): Promise<WorkerStartConfig> {
  const identity = await resolveCodeBuddyIdentity({ resolveProduct: resolveSessionStartupProduct })
  if (!identity)
    throw new Error('CodeBuddy is unavailable: codebuddy is not installed or could not be started')
  return baseConfig('codebuddy', options, path, context, {
    runtimeExecutable: identity.executable,
    runtimeNodeExecutable: identity.nodeExecutable,
    codebuddyIdentityEnv: identity.identityEnvironment,
  })
}
function buildClaude(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
) {
  return baseConfig('claude', options, path, context)
}
function buildCodex(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
) {
  return baseConfig('codex', options, path, context, {
    ...(options.modelProviderId ? { modelProviderId: options.modelProviderId } : {}),
    ...(context.codexCatalogDir ? { codexCatalogDir: context.codexCatalogDir } : {}),
  })
}
function buildOpenCode(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
) {
  const config = baseConfig('opencode', options, path, context, {
    ...(options.modelProviderId ? { modelProviderId: options.modelProviderId } : {}),
  })
  if (!config.systemPrompt) return config
  // v2 prompt 没有 system 字段，系统提示词以 instructions 文件注入；
  // 每个 session 独立文件名，避免并发会话互相覆盖。
  return {
    ...config,
    systemPromptFile: materializeSystemPromptFile(
      config.systemPrompt,
      join('opencode', `${options.sessionId}.md`),
    ),
  }
}

/**
 * 系统提示词落盘，供只接受「instruction 文件路径」的 Runtime 使用：
 * MiMo 的 `instructions` 与 pi 的 `--append-system-prompt`。
 *
 * 路径在 daemon 侧生成、Worker 只接收路径；Worker 启动时已叠加
 * BEECODEAI_ENV / BEECODEAI_DIR，getBeecodeaiDir() 在 Worker 里也返回部署数据根。
 *
 * 已知边界（MiMo）：修复前已产生的会话把 system 存在首条用户消息里，resume 时会继续按旧行为每步注入，
 * 且 MiMo 无清除入口，因此不做旧会话迁移；新会话即为修复后行为。
 *
 * 返回文件绝对路径：不受 session workdir 影响，也不污染客户代码库。
 */
function materializeSystemPromptFile(content: string, relativePath = 'system-prompt.md'): string {
  const dir = join(getBeecodeaiDir(), 'runtime')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, relativePath)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, file)
  return file
}

function buildMimo(
  options: CreateRuntimeWorkerSessionOptions,
  path: string,
  context: WorkerDefinitionContext,
) {
  const config = baseConfig('mimocode', options, path, context, {
    ...(options.modelProviderId ? { modelProviderId: options.modelProviderId } : {}),
  })
  if (!config.systemPrompt) return config
  return { ...config, systemPromptFile: materializeSystemPromptFile(config.systemPrompt) }
}

async function cleanDirectory(
  config: WorkerStartConfig,
  path: keyof WorkerStartConfig,
): Promise<void> {
  const target = config[path]
  if (typeof target === 'string') await rm(target, { recursive: true, force: true })
}

export const managedRuntimeWorkerDefinitions = {
  claude: define('claude', buildClaude, loadClaude, {
    providerEnvLabel: 'Claude',
    cleanPrivateFiles: noPrivateFileCleanup,
  }),
  codex: define('codex', buildCodex, loadCodex, {
    providerEnvLabel: 'Codex',
    cleanPrivateFiles: noPrivateFileCleanup,
  }),
  opencode: define('opencode', buildOpenCode, loadOpenCode, {
    providerEnvLabel: 'OpenCode',
    cleanPrivateFiles: (config) => cleanDirectory(config, 'systemPromptFile'),
  }),
  codebuddy: define('codebuddy', buildCodeBuddy, loadCodeBuddy, {
    providerEnvLabel: 'CodeBuddy',
    cleanPrivateFiles: noPrivateFileCleanup,
  }),
  goose: define('goose', buildGoose, loadGoose, {
    providerEnvLabel: 'Goose',
    cleanPrivateFiles: noPrivateFileCleanup,
  }),
  mimocode: define('mimocode', buildMimo, loadMimo, {
    providerEnvLabel: 'MiMo',
    cleanPrivateFiles: noPrivateFileCleanup,
  }),
  qwencode: define('qwencode', buildQwen, loadQwen, {
    providerEnvLabel: 'Qwen',
    cleanPrivateFiles: noPrivateFileCleanup,
  }),
  kimicode: define('kimicode', buildKimi, loadKimi, {
    providerEnvLabel: 'Kimi',
    cleanPrivateFiles: noPrivateFileCleanup,
  }),
  deepseekharness: define('deepseekharness', buildDeepSeekHarness, loadDeepSeekHarness, {
    providerEnvLabel: 'DeepSeek Harness',
    cleanPrivateFiles: (config) => cleanDirectory(config, 'deepseekHarnessDir'),
  }),
  pi: define('pi', buildPi, loadPi, { cleanPrivateFiles: noPrivateFileCleanup }),
  antigravity: define('antigravity', buildAntigravity, loadAntigravity, {
    providerEnvLabel: 'Google Antigravity',
    cleanPrivateFiles: noPrivateFileCleanup,
  }),
} satisfies Record<ManagedRuntimeType, ManagedRuntimeWorkerDefinition>

export function getManagedRuntimeWorkerDefinition(
  runtimeType: ManagedRuntimeType,
): ManagedRuntimeWorkerDefinition {
  return managedRuntimeWorkerDefinitions[runtimeType]
}
