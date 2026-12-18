/**
 * RPC Handlers — Runtime 管理
 *
 * agent/modelOptions：返回 Agent 配置页所需的 Runtime 模型能力
 *
 * CodeBuddy 内置模型查询直接读取当前电脑的官方 CLI 配置；成功清单在进程内缓存
 * 30 分钟（登录成功/退出时失效），避免每次打开选择器都等 CLI 目录同步。
 */
import { parseInbound } from '../api-helpers'
import { getBeecodeaiDir } from '../env-config'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import { resolveAntigravityCliContext } from '../runtime/antigravity/cli'
import { probeAntigravityLoginState } from '../runtime/antigravity/login-state'
import {
  antigravityModelCacheKey,
  readAntigravityModelCache,
  writeAntigravityModelCache,
} from '../runtime/antigravity/model-cache'
import {
  antigravityCatalogFailureDetail,
  antigravityCatalogFailureMessage,
  probeAntigravityModelCatalog,
} from '../runtime/antigravity/model-catalog'
import { createCodeBuddySdkLaunch, resolveCodeBuddyIdentity } from '../runtime/codebuddy/context'
import { readCodeBuddyLoginState } from '../runtime/codebuddy/login-state'
import {
  codeBuddyModelCacheKey,
  readCodeBuddyModelCache,
  writeCodeBuddyModelCache,
} from '../runtime/codebuddy/model-cache'
import { readSettledCodeBuddyModels } from '../runtime/codebuddy/model-catalog'
import { getContextCompactionCapability } from '../runtime/compaction-capability'
import {
  resolveDshDefaultContextWindows,
  resolveRecommendedModelApi,
} from '../runtime/deepseekharness/config'
import {
  type EngineCredential,
  probeEngineLogin,
  readEngineCredential,
  readEngineCredentialSecret,
} from '../runtime/engine-credentials'
import { assertEngineInstallSupported } from '../runtime/engine-install-support'
import { buildEnginePolicy, compatMaxFor } from '../runtime/engine-policy'
import {
  MANAGED_RUNTIME_MANIFEST,
  type ManagedRuntimeType,
} from '../runtime/managed-runtime-manifest'
import { BUILTIN_MODEL_RUNTIME_TYPES, getRuntimeManager } from '../runtime/manager'
import { resolveMimoRecommendedModelApi } from '../runtime/mimo/official'
import { getOpenCodeAvailability } from '../runtime/opencode/product'
import { isRuntimeInstalled } from '../runtime/presence'
import { compareSemver, isNewerVersion } from '../runtime/version-utils'
import {
  AgentModelOptionsParamsSchema,
  DependencyInstallParamsSchema,
  ProviderSelfTestParamsSchema,
  RuntimeCredentialParamsSchema,
  RuntimeInfoParamsSchema,
  RuntimeInstallParamsSchema,
  RuntimeProbeParamsSchema,
} from '../schemas/wire-inbound/runtime'
import type { RuntimeInfoOut } from '../schemas/wire-outbound/daemon'
import { RuntimeInfoSchema, SystemDependencySchema } from '../schemas/wire-outbound/daemon'
import type {
  AgentModelOptionsResponse,
  BuiltinModels,
  RuntimeModelInfo,
  ToolInstallResponse,
} from '../schemas/wire-outbound/runtime'
import {
  AgentModelOptionsResponseSchema,
  ProviderSelfTestResponseSchema,
  RuntimeCredentialResponseSchema,
  RuntimeProbeResponseSchema,
} from '../schemas/wire-outbound/runtime'
import { getGitDependency, isGitBashRequiredRuntime } from '../services/git-dependency'
import { getLoginEnvironment, mergeProductPath } from '../services/login-shell'
import { selfTestModelProvider } from '../services/model-provider-self-test'
import { getToolInstaller, isInstallableRuntimeType } from '../services/tool-installer'

/** 不支持内置模型时的统一响应 */
const NOT_SUPPORTED: BuiltinModels = {
  supported: false,
  loggedIn: false,
  account: null,
  items: [],
  emptyMessage: '当前 Runtime 不支持内置模型，请使用自配模型',
}

/**
 * 无官方模型列表的引擎只暴露「默认模型」：value 为空串表示让引擎使用自身
 * 登录与默认模型（与出站 schema 的 value="" 默认模型语义一致）。
 */
const DEFAULT_BUILTIN_MODEL: RuntimeModelInfo = {
  value: '',
  displayName: '默认模型',
  description: '使用该编程引擎自身登录与默认模型',
}

// 数组顺序即 Agent 创建页「接口协议」候选顺序与默认选中优先级：
// OpenAI 兼容（openai.chat）优先，其次 Anthropic，最后 OpenAI Responses。
const MODEL_APIS = {
  claude: ['anthropic.messages'],
  codex: ['openai.responses'],
  opencode: ['openai.chat', 'anthropic.messages'],
  codebuddy: ['openai.chat'],
  goose: ['openai.chat', 'anthropic.messages'],
  mimocode: ['openai.chat', 'anthropic.messages'],
  qwencode: ['openai.chat', 'anthropic.messages'],
  kimicode: ['openai.chat', 'anthropic.messages'],
  deepseekharness: ['openai.chat', 'anthropic.messages', 'openai.responses'],
  pi: ['openai.chat', 'anthropic.messages'],
  antigravity: ['google.generative-ai'],
} as const

const PROFILE_MODEL_API = {
  anthropic: 'anthropic.messages',
  openai: 'openai.chat',
  openaiResponses: 'openai.responses',
  gemini: 'google.generative-ai',
} as const

const EMPTY_CREDENTIAL: EngineCredential = {
  state: 'none',
  origin: 'none',
  modelId: null,
  modelApi: null,
  baseUrl: null,
  canFetchKey: false,
}

function defaultModelApiFor(type: ManagedRuntimeType) {
  return PROFILE_MODEL_API[MANAGED_RUNTIME_MANIFEST[type].acceptance.providerProfile]
}

const REASONING_EFFORTS = {
  claude: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
  codex: [null, 'minimal', 'low', 'medium', 'high', 'xhigh'],
  opencode: [null, 'low', 'medium', 'high'],
  codebuddy: [null, 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  goose: [null, 'low', 'medium', 'high', 'max'],
  mimocode: [null, 'low', 'medium', 'high'],
  qwencode: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
  kimicode: [null, 'low', 'medium', 'high'],
  deepseekharness: [null, 'low', 'high', 'max'],
  pi: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
  antigravity: [null, 'low', 'medium', 'high', 'xhigh', 'max'],
} as const

// 数组顺序即 Agent 编辑页「模式」候选顺序与默认选中优先级。
// DSH 的 PTC 在前 = 新默认；Pi 的标准模式在前 = 保持现状，代码模式手动开。
// 只有实现了该概念的 runtime 有候选；前端按候选列表是否非空决定是否显示选择器。
const TOOLS_MODES = {
  claude: [],
  codex: [],
  opencode: [],
  codebuddy: [],
  goose: [],
  mimocode: [],
  qwencode: [],
  kimicode: [],
  deepseekharness: ['ptc', 'native'],
  pi: ['native', 'codemode'],
  antigravity: [],
} as const

/**
 * 该 runtime 的推荐接口协议：
 * - 官方 MiMo Provider（openaiUrl 命中 xiaomimimo.com）→ openai.chat（音频只走 OpenAI）；
 * - 其余情况（其它 runtime、MiMo 配 DeepSeek 官方 Provider）原样沿用现有 DeepSeek 判定，
 *   不移除已有徽标。
 */
function resolveRecommendedModelApiForRuntime(
  runtimeType: string,
  supportedModelApis: readonly string[],
  provider: { anthropicUrl: string | null; openaiUrl: string | null; geminiUrl?: string | null },
): 'anthropic.messages' | 'openai.chat' | 'google.generative-ai' | null {
  if (runtimeType === 'antigravity')
    return supportedModelApis.includes('google.generative-ai') && provider.geminiUrl
      ? 'google.generative-ai'
      : null
  if (runtimeType === 'mimocode') {
    return (
      resolveMimoRecommendedModelApi(supportedModelApis, provider.openaiUrl) ??
      resolveRecommendedModelApi(supportedModelApis, provider.anthropicUrl)
    )
  }
  return resolveRecommendedModelApi(supportedModelApis, provider.anthropicUrl)
}

const buildAgentModelOptions: RpcHandler<
  Record<string, unknown>,
  AgentModelOptionsResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound('daemon/agent/modelOptions', AgentModelOptionsParamsSchema, rawParams)

  const supportedModelApis = MODEL_APIS[params.runtimeType]
  const compaction = getContextCompactionCapability(params.runtimeType)
  const base = {
    modelApis: [...supportedModelApis],
    defaultModelApi: defaultModelApiFor(params.runtimeType),
    providerRecommendations: (params.providers ?? []).map((provider) => ({
      providerId: provider.id,
      modelApi: resolveRecommendedModelApiForRuntime(
        params.runtimeType,
        supportedModelApis,
        provider,
      ),
      defaultContextWindows:
        params.runtimeType === 'deepseekharness'
          ? resolveDshDefaultContextWindows(provider.anthropicUrl)
          : null,
    })),
    reasoningEfforts: [...REASONING_EFFORTS[params.runtimeType]],
    reasoningEffortModelApis:
      params.runtimeType === 'opencode' || params.runtimeType === 'mimocode'
        ? (['openai.chat'] as Array<
            'anthropic.messages' | 'openai.chat' | 'openai.responses' | 'google.generative-ai'
          >)
        : undefined,
    contextCompaction: compaction.supported
      ? {
          supported: true as const,
          defaultPercent: compaction.defaultPercent,
          minPercent: compaction.minPercent,
          maxPercent: compaction.maxPercent,
          maxEffectivePercent: compaction.maxEffectivePercent,
          maxEffectiveReserveTokens: compaction.maxEffectiveReserveTokens,
          effectiveWindowLimitTokens: compaction.effectiveWindowLimitTokens,
          maxPercentWithoutWindow: compaction.maxPercentWithoutWindow,
          requiresContextWindow: compaction.requiresContextWindow,
        }
      : { supported: false as const },
    toolsModes: [...TOOLS_MODES[params.runtimeType]],
  }

  // 不支持的 runtime → 直接返回
  if (!BUILTIN_MODEL_RUNTIME_TYPES.has(params.runtimeType)) {
    return { ...base, builtinModels: NOT_SUPPORTED }
  }

  // Antigravity 的内置模型来自 CLI 自己的 Google 账号登录；状态用官方 login --status 探活，
  // 未安装/未登录都如实上报，避免给了点了必然失败的登录提示。
  if (params.runtimeType === 'antigravity') {
    const env = await getLoginEnvironment(getBeecodeaiDir())
    const { PATH } = mergeProductPath({ ...env }, process.platform)
    const installed = isRuntimeInstalled('antigravity', { searchPath: PATH ?? '' })
    if (!installed) {
      return {
        ...base,
        builtinModels: {
          supported: true,
          loggedIn: false,
          status: 'not-installed',
          account: null,
          items: [],
          emptyMessage: 'Google Antigravity 未安装',
        },
      }
    }
    const login = await probeAntigravityLoginState()
    if (login.state !== 'logged-in') {
      return {
        ...base,
        builtinModels: {
          supported: true,
          loggedIn: false,
          status: 'logged-out',
          account: null,
          items: [],
          emptyMessage: '登录后可使用 Google Antigravity 内置模型',
        },
      }
    }
    const account = login.accountName?.includes('@') ? { email: login.accountName } : null
    try {
      const context = await resolveAntigravityCliContext()
      if (!context) throw new Error('无法定位 agy 可执行文件')
      const cacheKey = antigravityModelCacheKey(context.executable, login.accountName)
      const cached = readAntigravityModelCache(cacheKey)
      if (cached) return { ...base, builtinModels: { ...cached, account } }

      const families = await probeAntigravityModelCatalog({
        executable: context.executable,
        env: context.env,
      })
      const builtinModels: BuiltinModels = {
        supported: true,
        loggedIn: true,
        status: 'ok',
        account,
        items: [
          { ...DEFAULT_BUILTIN_MODEL },
          ...families.map((family) => ({
            value: family.value,
            displayName: family.displayName,
            description: '',
            reasoningEffortOptions: family.reasoningEffortOptions,
          })),
        ],
        emptyMessage: '',
      }
      writeAntigravityModelCache(cacheKey, builtinModels)
      return { ...base, builtinModels }
    } catch (error) {
      // 原始错误/堆栈/cause 留在 daemon 日志供诊断；对外只给用户能看懂的简短中文。
      console.warn(
        '[antigravity-model-options] failed to read model catalog: %s',
        antigravityCatalogFailureDetail(error),
      )
      return {
        ...base,
        builtinModels: {
          supported: true,
          loggedIn: true,
          status: 'read-failed',
          account,
          items: [{ ...DEFAULT_BUILTIN_MODEL }],
          emptyMessage: antigravityCatalogFailureMessage(error),
        },
      }
    }
  }

  // 除 CodeBuddy 外的引擎没有官方模型列表查询；内置模型只能用引擎自身默认模型，
  // 本机配置的具体模型不进入可选值（服务端会拒绝非空 builtinModel）。
  if (params.runtimeType !== 'codebuddy') {
    const credential = await readEngineCredential(params.runtimeType)
    if (credential.state === 'none') {
      return {
        ...base,
        builtinModels: {
          supported: false,
          loggedIn: false,
          account: null,
          items: [],
          emptyMessage: '这台电脑上还没有可用的内置模型，请使用自配模型',
        },
      }
    }
    return {
      ...base,
      builtinModels: {
        supported: true,
        loggedIn: credential.state === 'logged-in',
        account: null,
        // 非 CodeBuddy 引擎只能用自身默认模型；具体模型只用于展示，不能作为可选值，
        // 否则服务端按「该编程引擎只支持默认模型」拒绝创建。
        items: [DEFAULT_BUILTIN_MODEL],
        emptyMessage: '',
      },
    }
  }

  // ── CodeBuddy 路径 ──────────────────────────────────────────
  // 登录态先算，任何分支都如实上报：不能把「未安装」「列模型失败」都说成未登录，
  // 否则选择器会给一个点了必然失败的登录按钮。
  const loginState = await readCodeBuddyLoginState({
    env: await getLoginEnvironment(getBeecodeaiDir()),
  })
  const loggedIn = loginState.state === 'logged-in'
  try {
    const cwd = getBeecodeaiDir()
    const identity = await resolveCodeBuddyIdentity({ cwd })
    if (!identity) {
      return {
        ...base,
        builtinModels: {
          supported: true,
          loggedIn,
          status: 'not-installed',
          account: null,
          items: [],
          emptyMessage: 'CodeBuddy 未安装或无法启动',
        },
      }
    }
    if (!loggedIn) {
      // 未登录不启 CLI：起了也拿不到模型，还会拖慢首次打开选择器。
      return {
        ...base,
        builtinModels: {
          supported: true,
          loggedIn: false,
          status: 'logged-out',
          account: null,
          items: [],
          emptyMessage: '登录后可使用 CodeBuddy 内置模型',
        },
      }
    }
    const cacheKey = codeBuddyModelCacheKey({
      executable: identity.executable,
      configDir: identity.environment.CODEBUDDY_CONFIG_DIR ?? identity.environment.HOME ?? '',
      accountName: loginState.accountName,
      productEnvironment:
        identity.environment.CODEBUDDY_INTERNET_ENVIRONMENT ??
        identity.environment.CODEBUDDY_INTERNET_ENVIROMENT ??
        identity.environment.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT ??
        '',
    })
    const cached = readCodeBuddyModelCache(cacheKey)
    if (cached) return { ...base, builtinModels: cached }

    const launch = createCodeBuddySdkLaunch(identity)
    const { unstable_v2_createSession } = await import('@tencent-ai/agent-sdk')

    // 创建临时 session，仅用于查询可用模型列表
    const session = unstable_v2_createSession({
      cwd,
      pathToCodebuddyCode: launch.path,
      ...(launch.executable ? { executable: launch.executable } : {}),
      permissionMode: 'bypassPermissions',
      env: identity.environment,
      settingSources: ['project'],
    })

    try {
      await session.connect()

      const settled = await readSettledCodeBuddyModels(session, launch.packageRoot)
      const models = settled.models
        .filter((model) => model.modelId.trim().length > 0)
        .map((model) => ({
          value: model.modelId,
          displayName: model.name || model.modelId,
          description: model.description || '',
        }))

      const result: BuiltinModels = {
        supported: true,
        loggedIn: true,
        status: models.length === 0 ? 'empty' : 'ok',
        account: null, // getAvailableModels 不返回账号信息
        // 第一项固定是「默认模型」：空 value 表示跟随账号默认，首跑与 Agent 表单都靠它。
        items: models.length === 0 ? [] : [{ ...DEFAULT_BUILTIN_MODEL }, ...models],
        emptyMessage: models.length === 0 ? 'CodeBuddy 当前没有返回可用模型' : '',
      }
      // A list that may still be the CLI's bundled pre-sync catalog must not be
      // cached: once the cache holds it, every later read returns it again and
      // closing the session aborts the CLI's own refresh (reproduced on the npm CLI).
      if (models.length > 0 && settled.cacheable) writeCodeBuddyModelCache(cacheKey, result)
      return { ...base, builtinModels: result }
    } finally {
      try {
        session.close()
      } catch {
        // best-effort
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ...base,
      builtinModels: {
        supported: true,
        loggedIn: true,
        status: 'read-failed',
        account: null,
        items: [],
        emptyMessage: `读取 CodeBuddy 模型列表失败：${msg}`,
      },
    }
  }
}

/** agent/modelOptions 出站投影：产出方自校验，未知字段在此被拦截。 */
export const handleAgentModelOptions: RpcHandler<
  Record<string, unknown>,
  AgentModelOptionsResponse
> = async (ctx, rawParams) =>
  AgentModelOptionsResponseSchema.parse(await buildAgentModelOptions(ctx, rawParams))

/**
 * status 视图：只回答"这台电脑装没装"。
 *
 * 登录环境只采一次；POSIX 采集失败会抛出（上层返回错误，而不是把引擎全列成未安装），
 * Windows 的采集在内部降级，页面结果与 worker 实际环境一致。
 * 只列出构建包含、适配器已注册且本平台支持的 runtime，页面上因此只有"可用 / 未安装"两种。
 */
function warnFilteredRuntime(type: string): void {
  console.warn('[runtimeInfo] status view filtered unsupported runtime: %s', type)
}

async function listInstalledRuntimeInfos(): Promise<RuntimeInfoOut[]> {
  const installer = getToolInstaller()
  const env = await getLoginEnvironment(getBeecodeaiDir())
  const { PATH } = mergeProductPath({ ...env }, process.platform)
  const searchPath = PATH ?? ''
  const infos = getRuntimeManager().listInstalledInfos(searchPath)
  // OpenCode 的 PATH 可能存在但不可用（Linux 桌面 GUI / 旧 v1），status/engines
  // 视图必须和真实解析一致，不能先标可再让会话启动失败。
  const checked = await Promise.all(
    infos.map(async (info) => {
      if (info.type !== 'opencode' || info.availability !== 'available') return info
      const availability = await getOpenCodeAvailability(searchPath)
      if (availability.available) return info
      return {
        ...info,
        availability: 'unavailable' as const,
        unavailableReason: availability.reason ?? '未安装',
      }
    }),
  )
  return checked.flatMap((info) => {
    // 平台不支持的引擎不作为选项出现在 Agent 页，只留日志给诊断
    if (!isInstallableRuntimeType(info.type) || !installer.isSupported(info.type)) {
      warnFilteredRuntime(info.type)
      return []
    }
    return [
      RuntimeInfoSchema.parse({
        ...info,
        supported: installer.isSupported(info.type),
        installable: true,
        installing: installer.getState(info.type).installing,
      }),
    ]
  })
}

async function scanEngineCredential(type: string): Promise<EngineCredential> {
  return Promise.race([
    readEngineCredential(type as ManagedRuntimeType),
    new Promise<EngineCredential>((resolve) => setTimeout(() => resolve(EMPTY_CREDENTIAL), 300)),
  ])
}

export const handleRuntimeInfo: RpcHandler<Record<string, unknown>, unknown> = async (
  _ctx,
  rawParams,
) => {
  const params = parseInbound('daemon/runtime/runtimeInfo', RuntimeInfoParamsSchema, rawParams)
  // 三个视图共用同一份排序：电脑详情、首跑页、Agent 表单看到的引擎顺序一致。
  const policy = buildEnginePolicy(params.engines)
  // 登录态只在 CodeBuddy 可用时才读；登录环境用 CLI 同一份（HOME/LOCALAPPDATA 由它决定），
  // 且只在真要用到时才采集，避免没有 CodeBuddy 的机器多做一次登录 shell。
  let loginEnvironment: Promise<Readonly<Record<string, string>>> | undefined
  const readLogin = async () => {
    loginEnvironment ??= getLoginEnvironment(getBeecodeaiDir())
    return readCodeBuddyLoginState({ env: await loginEnvironment })
  }
  if (params.view === 'engines') {
    const items = await listInstalledRuntimeInfos()
    const withCredential = await Promise.all(
      items.map(async (item) => ({
        ...item,
        // 未安装的引擎没有可执行文件，读到的配置也用不上；不读，直接 none。
        credential:
          item.availability === 'available'
            ? await scanEngineCredential(item.type)
            : EMPTY_CREDENTIAL,
        // 首跑要按登录态决定点行后走哪条路径，engines 视图也要带上。
        ...(item.type === 'codebuddy' && item.availability === 'available'
          ? { login: await readLogin() }
          : {}),
        ...(item.type === 'antigravity' && item.availability === 'available'
          ? { login: await probeAntigravityLoginState() }
          : {}),
      })),
    )
    return { items: policy.order(RuntimeInfoSchema.array().parse(withCredential)) }
  }
  if (params.view === 'status') {
    return { items: policy.order(await listInstalledRuntimeInfos()) }
  }
  const installer = getToolInstaller()
  const dependency =
    process.platform === 'win32'
      ? await getGitDependency().getInfo({ checkLatest: true, latestTimeoutMs: 2_000 })
      : undefined
  const dependencyBlocksEngines = dependency !== undefined && dependency.status !== 'ready'
  const items = await Promise.all(
    (await getRuntimeManager().listRuntimeInfos()).map(async (info) => {
      if (!isInstallableRuntimeType(info.type)) {
        return { ...info, installable: false, installing: false }
      }
      const status = installer.getState(info.type)
      // 云端 compat.max 是安装/升级目标；只对能指定版本的引擎生效，其它保持现状。
      const compatMax = compatMaxFor(policy.compatFor(info.type), info.type, process.platform)
      const rawLatest =
        compatMax ??
        (info.availability === 'available' ? await installer.latestVersion(info.type) : undefined)
      // T clamp / 缓存窗口保护只在 macOS DSH 内生效，其它 runtime 保持原 latest 语义。
      const target = installer.runtimeTarget(info.type, info.version, rawLatest)
      const latestVersion = compatMax ?? target.latestVersion
      const { installable } = target
      // 已装高于 max：只提示，由用户决定是否装回；不自动降级、不阻断。
      const compatOutOfRange =
        compatMax !== null &&
        info.version !== undefined &&
        compareSemver(info.version, compatMax) > 0
      // 桌面版当前且没有 npm 升级目标时，旧的安装失败不能盖在可用的桌面版上。
      const showInstallError =
        !installer.isMacDeepSeekHarness(info.type) ||
        installable ||
        info.availability !== 'available'
      return {
        ...info,
        supported: installer.isSupported(info.type),
        installable,
        installing: status.installing,
        ...(status.phase ? { installPhase: status.phase } : {}),
        ...(status.elapsedMs !== undefined ? { installElapsedMs: status.elapsedMs } : {}),
        ...(status.error && showInstallError ? { error: status.error } : {}),
        ...(status.errorDetail && showInstallError ? { errorDetail: status.errorDetail } : {}),
        ...(info.type === 'codebuddy' && info.availability === 'available'
          ? { login: await readLogin() }
          : {}),
        ...(info.type === 'antigravity' && info.availability === 'available'
          ? { login: await probeAntigravityLoginState() }
          : {}),
        ...(latestVersion ? { latestVersion } : {}),
        ...(latestVersion && info.version && isNewerVersion(latestVersion, info.version)
          ? { updateAvailable: true }
          : {}),
        ...(compatOutOfRange ? { compatOutOfRange: true } : {}),
        ...(dependencyBlocksEngines && isGitBashRequiredRuntime(info.type)
          ? { blockedByDependency: 'git-for-windows' as const }
          : {}),
      }
    }),
  )
  return {
    items: policy.order(RuntimeInfoSchema.array().parse(items)),
    ...(dependency ? { dependencies: [SystemDependencySchema.parse(dependency)] } : {}),
  }
}

export const handleRuntimeCredential: RpcHandler<Record<string, unknown>, unknown> = async (
  _ctx,
  rawParams,
) => {
  const params = parseInbound('daemon/runtime/credential', RuntimeCredentialParamsSchema, rawParams)
  const secret = await readEngineCredentialSecret(params.runtimeType)
  return RuntimeCredentialResponseSchema.parse({ credential: secret })
}

export const handleRuntimeProbe: RpcHandler<Record<string, unknown>, unknown> = async (
  _ctx,
  rawParams,
) => {
  const params = parseInbound('daemon/runtime/probe', RuntimeProbeParamsSchema, rawParams)
  return RuntimeProbeResponseSchema.parse(await probeEngineLogin(params.runtimeType))
}

export const handleRuntimeInstall: RpcHandler<
  Record<string, unknown>,
  ToolInstallResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound('daemon/runtime/install', RuntimeInstallParamsSchema, rawParams)
  if (!isInstallableRuntimeType(params.runtimeType)) {
    throw new RpcError('InvalidParams', '内嵌 Runtime 无需单独安装')
  }
  // 手机服务端版只预装 Pi：引擎安装依赖 npm 全局安装和常规 Android 之外的路径假设，
  // 产品不提供（44613 决策）。明确报错，避免用户以为“点了没反应”。
  assertEngineInstallSupported(params.runtimeType)
  // max 是目标版本；不支持指定版本的引擎忽略 compat，按现状安装。
  const version = compatMaxFor(params.compat, params.runtimeType, process.platform)
  // 线上合同只回 installing；阶段与失败详情由 runtimeInfo 轮询下发。
  return {
    installing: getToolInstaller().install(
      params.runtimeType,
      version === null ? undefined : { version },
    ).installing,
  }
}

export const handleDependencyInstall: RpcHandler<
  Record<string, unknown>,
  ToolInstallResponse
> = async (_ctx, rawParams) => {
  parseInbound('daemon/dependency/install', DependencyInstallParamsSchema, rawParams)
  return { installing: (await getGitDependency().install()).installing }
}

/**
 * 模型供应商自检：由本机（用户自己的网络）出站，支持内网/本机 provider。
 * 校验失败只回 code/message/httpStatus/rawResponse，完整堆栈只进日志（带 requestId）。
 */
export const handleProviderSelfTest: RpcHandler<Record<string, unknown>, unknown> = async (
  ctx,
  rawParams,
) => {
  const params = parseInbound(
    'daemon/runtime/providerSelfTest',
    ProviderSelfTestParamsSchema,
    rawParams,
  )
  const result = await selfTestModelProvider(
    {
      apiKey: params.apiKey,
      anthropicUrl: params.anthropicUrl,
      openaiUrl: params.openaiUrl,
      ...(params.geminiUrl ? { geminiUrl: params.geminiUrl } : {}),
      isSupportResponsesApi: params.isSupportResponsesApi,
      modelId: params.modelId,
    },
    { requestId: ctx.requestId },
  )
  return ProviderSelfTestResponseSchema.parse(result)
}
