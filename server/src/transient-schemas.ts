import { z } from 'zod'
import { MANAGED_RUNTIME_TYPES } from './schemas/runtime-types.js'

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict()
const inbound = <T extends z.ZodRawShape>(shape: T) => z.object(shape)
const nonnegative = z.number().nonnegative()

const builtinModelsResponse = inbound({
  supported: z.boolean(),
  loggedIn: z.boolean(),
  // 老 Daemon 不返回：webapp 按 loggedIn 兜底。
  status: z.enum(['ok', 'logged-out', 'not-installed', 'read-failed', 'empty']).optional(),
  account: inbound({
    email: z.string().optional(),
    organization: z.string().optional(),
  }).nullable(),
  items: z.array(
    inbound({
      value: z.string(),
      displayName: z.string(),
      description: z.string(),
      // 老 Daemon 不返回该字段；缺省/空数组表示无强度选项。
      reasoningEffortOptions: z.array(z.string()).optional(),
    }),
  ),
  emptyMessage: z.string(),
})
export const agentModelOptionsResponse = inbound({
  modelApis: z.array(
    z.enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'google.generative-ai']),
  ),
  // 老 Daemon 不返回：webapp 回退 modelApis[0]。
  defaultModelApi: z
    .enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'google.generative-ai'])
    .optional(),
  // 老 Daemon 不返回该字段：缺省即无 provider 推荐/默认窗口（不是失败）。
  providerRecommendations: z
    .array(
      inbound({
        providerId: z.number().int().positive(),
        modelApi: z
          .enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'google.generative-ai'])
          .nullable(),
        defaultContextWindows: z
          .record(
            z.enum(['anthropic.messages', 'openai.chat', 'openai.responses']),
            z.number().int().positive(),
          )
          .nullable(),
      }),
    )
    .optional(),
  builtinModels: builtinModelsResponse,
  reasoningEfforts: z.array(z.string().nullable()),
  reasoningEffortModelApis: z
    .array(
      z.enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'google.generative-ai']),
    )
    .optional(),
  contextCompaction: z
    .discriminatedUnion('supported', [
      z.object({
        supported: z.literal(true),
        defaultPercent: z.number().min(0).max(100),
        minPercent: z.number().int().min(0).max(100),
        maxPercent: z.number().int().min(0).max(100),
        maxEffectivePercent: z.number().min(0).max(100),
        maxEffectiveReserveTokens: z.number().int().positive().nullable(),
        effectiveWindowLimitTokens: z.number().int().positive().nullable(),
        maxPercentWithoutWindow: z.number().min(0).max(100).nullable(),
        requiresContextWindow: z.boolean(),
      }),
      z.object({ supported: z.literal(false) }),
    ])
    .optional(),
  // 老 Daemon 不返回该字段：缺省即「该 runtime 没有工具模式候选」，不能整体判失败。
  toolsModes: z.array(z.enum(['native', 'ptc', 'codemode'])).optional(),
})
export const codeBuddyAuthStartResponse = inbound({
  linkExpiresAt: z.number().int().positive(),
  attemptId: z.string().uuid(),
  authUrl: z.url(),
  expiresAt: z.number().int().positive(),
})
export const codeBuddyAuthStatusResponse = inbound({
  status: z.enum(['pending', 'succeeded', 'failed', 'expired']),
  /** 授权链接发布时刻 + 60 秒（CLI 的 control request 超时）；只用于界面倒计时。 */
  linkExpiresAt: z.number().int().positive().optional(),
  /** 中文人话，界面直接显示。 */
  error: z.string().optional(),
  /** SDK / CLI 原始错误，进详情与日志。 */
  errorDetail: z.string().optional(),
})
export const codeBuddyAuthCancelResponse = inbound({ cancelled: z.boolean() })
export const codeBuddyAuthLogoutResponse = strict({ loggedOut: z.boolean() })

export const antigravityAuthStartResponse = inbound({
  attemptId: z.string().uuid(),
  url: z.url(),
  expiresAt: z.number().int().positive(),
})
export const antigravityAuthSubmitCodeResponse = inbound({
  status: z.enum(['succeeded', 'failed', 'expired', 'cancelled']),
  error: z.string().optional(),
  errorDetail: z.string().optional(),
})
export const antigravityAuthCancelResponse = inbound({ cancelled: z.boolean() })
export const antigravityAuthLogoutResponse = strict({ loggedOut: z.boolean() })
export const interruptResponse = inbound({ interrupted: z.literal(true) })

const sessionCheckpointResponse = inbound({
  runtimeType: z.enum(MANAGED_RUNTIME_TYPES).nullable(),
  runtimeSessionId: z.string().nullable(),
  lastConsumedEventId: z.number().int().nonnegative(),
  taskId: z.number().int().positive().nullable(),
  agentId: z.number().int().positive().nullable(),
}).nullable()

export const sessionStatusItemResponse = z.discriminatedUnion('runtimePresent', [
  inbound({
    sessionId: z.number().int().positive(),
    runtimePresent: z.literal(true),
    lastStatus: z.enum(['idle', 'turn_running', 'turn_error', 'background_running']),
    workdir: z.string().min(1),
    checkpoint: sessionCheckpointResponse,
  }),
  inbound({
    sessionId: z.number().int().positive(),
    runtimePresent: z.literal(false),
    lastStatus: z.enum(['not_running', 'preparing', 'ended', 'failed']),
    endedAt: z.number().optional(),
    endedReason: z.string().optional(),
    checkpoint: sessionCheckpointResponse,
  }),
])
export const sessionStatusResponse = inbound({ sessions: z.array(sessionStatusItemResponse) })
export const gitStatusResponse = z.discriminatedUnion('status', [
  inbound({
    status: z.literal('git'),
    branch: z.discriminatedUnion('kind', [
      inbound({ kind: z.literal('branch'), name: z.string() }),
      inbound({ kind: z.literal('detached'), oid: z.string() }),
      inbound({ kind: z.literal('unborn'), name: z.string() }),
    ]),
    isClean: z.boolean(),
    changes: z.array(
      inbound({ code: z.string(), path: z.string(), oldPath: z.string().optional() }),
    ),
  }),
  inbound({ status: z.literal('not_git') }),
  inbound({
    status: z.literal('error'),
    reason: z.enum(['timeout', 'output_limit', 'git_not_found', 'command_failed']),
    message: z.string(),
  }),
])
const contextPayload = inbound({
  contextWindow: nonnegative,
  tokensUsed: nonnegative,
  usagePercent: nonnegative,
  tokensLeft: nonnegative,
  model: z.string().optional(),
  source: z.string().optional(),
})
const runtimeFact = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion('status', [
    inbound({
      status: z.literal('available'),
      value,
      source: z.string(),
      observedAt: z.number(),
    }),
    inbound({
      status: z.literal('unavailable'),
      reason: z.enum(['sdk_not_supported', 'no_data']),
      message: z.string(),
    }),
  ])
export const sessionRuntimeInfoResponse = inbound({
  runtime: z.string(),
  context: runtimeFact(
    inbound({
      contextWindow: nonnegative,
      tokensUsed: nonnegative,
      usagePercent: z.number().min(0).max(100),
      tokensLeft: nonnegative,
    }),
  ),
  model: runtimeFact(z.string()),
  reasoningEffort: runtimeFact(z.string()),
})
export const contextUsageResponse = z.discriminatedUnion('status', [
  inbound({
    status: z.literal('available'),
    level: z.enum(['full', 'basic']),
    usage: contextPayload,
    runtime: z.string(),
  }),
  inbound({
    status: z.literal('unavailable'),
    reason: z.enum(['sdk_not_supported', 'no_data']),
    message: z.string(),
    detail: z.string().optional(),
    runtime: z.string(),
  }),
])
const providerSelfTestResult = strict({
  modelApi: z.enum([
    'anthropic.messages',
    'openai.chat',
    'openai.responses',
    'google.generative-ai',
  ]),
  modelId: z.string(),
  status: z.enum(['success', 'failed']),
  latencyMs: nonnegative,
  reply: z.string().optional(),
  error: strict({
    code: z.string(),
    message: z.string(),
    httpStatus: z.number().int().optional(),
    rawResponse: z.string().optional(),
  }).optional(),
})
export const providerSelfTestResponse = strict({ results: z.array(providerSelfTestResult) })
const tokenUsage = {
  inputTokens: nonnegative,
  outputTokens: nonnegative,
  cacheReadTokens: nonnegative,
  cacheCreationTokens: nonnegative,
  totalTokens: nonnegative,
  cacheHitRate: z.number().min(0).max(1).nullable(),
  reasoningTokens: nonnegative.optional(),
}
const canonicalUsageSource = z.enum([
  'claude',
  'codex',
  'opencode',
  'goose',
  'pi',
  'qwencode',
  'kimicode',
  'codebuddy',
  'mimocode',
  'deepseekharness',
])
/**
 * 入站宽、出站严：旧 daemon 仍发 ccusage 子命令名（qwen/kimi），解析即归一为 Runtime id；
 * usageResponse 因此只产出规范值。
 */
const usageSource = z
  .union([canonicalUsageSource, z.enum(['qwen', 'kimi'])])
  .transform((value) => (value === 'qwen' ? 'qwencode' : value === 'kimi' ? 'kimicode' : value))
  .pipe(canonicalUsageSource)
export const usageResponse = inbound({
  generatedAt: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  since: z.string(),
  until: z.string(),
  timezone: z.string(),
  ccusageVersion: z.string(),
  sources: z.array(
    z.discriminatedUnion('status', [
      inbound({
        source: usageSource,
        status: z.literal('ok'),
        totals: inbound(tokenUsage),
        daily: z.array(
          inbound({
            ...tokenUsage,
            date: z.string(),
            callCount: z.number().int().nonnegative().optional(),
          }),
        ),
        models: z.array(inbound({ ...tokenUsage, model: z.string() })),
        callCount: z.number().int().nonnegative().optional(),
      }),
      inbound({
        source: usageSource,
        status: z.literal('unavailable'),
      }),
      inbound({
        source: usageSource,
        status: z.literal('error'),
        error: z.string(),
      }),
    ]),
  ),
  taskUsage: z.array(
    inbound({
      ...tokenUsage,
      taskId: z.number().int().positive(),
      taskTitle: z.string(),
      agentId: z.number().int().positive(),
      agentName: z.string(),
      runtimeType: z.string(),
      sessionCount: z.number().int().nonnegative(),
    }),
  ),
  attribution: inbound({
    matchedSessions: z.number().int().nonnegative(),
    totalSessions: z.number().int().nonnegative(),
    matchedTokens: nonnegative,
    totalSessionTokens: nonnegative,
    sessionTokenCoverage: z.number().min(0).max(1).nullable(),
  }),
  warnings: z.array(z.string()).optional(),
})
const runtimeDependency = {
  id: z.literal('git-for-windows'),
  status: z.enum(['ready', 'missing', 'installing', 'error']),
  installable: z.boolean(),
  version: z.string().optional(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean().optional(),
  installPhase: z.enum(['queued', 'preparing', 'installing', 'verifying']).optional(),
  installElapsedMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  errorDetail: z.string().optional(),
}

/**
 * daemon 入站（宽进）：老 daemon 可能带展示名 name，strip 直接丢弃（Server 不读取）。
 */
const engineCredentialInbound = inbound({
  state: z.enum(['configured', 'logged-in', 'none']),
  origin: z.enum(['config', 'login', 'none']),
  modelId: z.string().nullable(),
  modelApi: z
    .enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'google.generative-ai'])
    .nullable(),
  baseUrl: z.string().nullable(),
  canFetchKey: z.boolean(),
})
const engineCredentialStrict = strict({
  state: z.enum(['configured', 'logged-in', 'none']),
  origin: z.enum(['config', 'login', 'none']),
  modelId: z.string().nullable(),
  modelApi: z
    .enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'google.generative-ai'])
    .nullable(),
  baseUrl: z.string().nullable(),
  canFetchKey: z.boolean(),
})

/** 只在 view=manage 时出现；目前只有 CodeBuddy 提供。老 daemon 不带 → 前端不渲染该行。 */
const runtimeLoginInbound = inbound({
  state: z.enum(['logged-in', 'none']),
  accountName: z.string().nullable(),
})
const runtimeLoginStrict = strict({
  state: z.enum(['logged-in', 'none']),
  accountName: z.string().nullable(),
})

export const runtimeInfoResponse = inbound({
  items: z.array(
    inbound({
      type: z.string(),
      supportsBuiltinModels: z.boolean(),
      included: z.boolean(),
      deliveryLevel: z.enum(['required', 'bestEffort']),
      execution: z.enum(['embedded', 'externalProduct']),
      registered: z.boolean(),
      availability: z.enum(['available', 'unavailable']),
      supported: z.boolean().optional(),
      installable: z.boolean(),
      installing: z.boolean(),
      installPhase: z.enum(['queued', 'preparing', 'installing', 'verifying']).optional(),
      installElapsedMs: z.number().int().nonnegative().optional(),
      error: z.string().optional(),
      errorDetail: z.string().optional(),
      unavailableReason: z.string().optional(),
      version: z.string().optional(),
      latestVersion: z.string().optional(),
      updateAvailable: z.boolean().optional(),
      compatOutOfRange: z.boolean().optional(),
      blockedByDependency: z.literal('git-for-windows').optional(),
      credential: engineCredentialInbound.nullable().optional(),
      login: runtimeLoginInbound.optional(),
    }),
  ),
  dependencies: z.array(inbound(runtimeDependency)).optional(),
})
/** 客户端出站（严出）。 */
export const runtimeInfoClientResponse = strict({
  items: z.array(
    strict({
      type: z.string(),
      supportsBuiltinModels: z.boolean(),
      included: z.boolean(),
      deliveryLevel: z.enum(['required', 'bestEffort']),
      execution: z.enum(['embedded', 'externalProduct']),
      registered: z.boolean(),
      availability: z.enum(['available', 'unavailable']),
      supported: z.boolean().optional(),
      installable: z.boolean(),
      installing: z.boolean(),
      installPhase: z.enum(['queued', 'preparing', 'installing', 'verifying']).optional(),
      installElapsedMs: z.number().int().nonnegative().optional(),
      error: z.string().optional(),
      errorDetail: z.string().optional(),
      unavailableReason: z.string().optional(),
      version: z.string().optional(),
      latestVersion: z.string().optional(),
      updateAvailable: z.boolean().optional(),
      compatOutOfRange: z.boolean().optional(),
      blockedByDependency: z.literal('git-for-windows').optional(),
      credential: engineCredentialStrict.nullable().optional(),
      login: runtimeLoginStrict.optional(),
    }),
  ),
  dependencies: z.array(strict(runtimeDependency)).optional(),
})
const credentialSecretInbound = inbound({
  apiKey: z.string().min(1),
  baseUrl: z.string().nullable(),
  modelId: z.string().min(1),
  modelApi: z.enum([
    'anthropic.messages',
    'openai.chat',
    'openai.responses',
    'google.generative-ai',
  ]),
})
const credentialSecretStrict = strict({
  apiKey: z.string().min(1),
  baseUrl: z.string().nullable(),
  modelId: z.string().min(1),
  modelApi: z.enum([
    'anthropic.messages',
    'openai.chat',
    'openai.responses',
    'google.generative-ai',
  ]),
})
export const runtimeCredentialResponse = inbound({
  credential: credentialSecretInbound.nullable(),
})
export const runtimeCredentialClientResponse = strict({
  credential: credentialSecretStrict.nullable(),
})
export const runtimeProbeResponse = inbound({
  ok: z.boolean(),
  code: z
    .enum(['AuthFailed', 'LoginExpired', 'Network', 'ModelUnavailable', 'Timeout', 'Unknown'])
    .optional(),
  latencyMs: z.number().int().nonnegative(),
})
export const runtimeProbeClientResponse = z.discriminatedUnion('ok', [
  strict({ ok: z.literal(true), latencyMs: z.number().int().nonnegative() }),
  strict({
    ok: z.literal(false),
    code: z.enum([
      'AuthFailed',
      'LoginExpired',
      'Network',
      'ModelUnavailable',
      'Timeout',
      'Unknown',
    ]),
    latencyMs: z.number().int().nonnegative(),
  }),
])
export const dependencyInstallParams = inbound({
  dependencyId: z.literal('git-for-windows'),
})
export const dependencyInstallResponse = inbound({ installing: z.boolean() })
export const toolInstallResponse = inbound({ installing: z.boolean() })
export const ccusageStatusResponse = inbound({
  installable: z.boolean(),
  available: z.boolean(),
  version: z.string().optional(),
  installing: z.boolean(),
  error: z.string().optional(),
})

const performanceQuantiles = inbound({
  p50: z.number().nullable(),
  p95: z.number().nullable(),
  p99: z.number().nullable(),
  sampleCount: z.number().int().nonnegative(),
})
const performanceMetrics = inbound({
  firstOutput: performanceQuantiles,
  requestTotal: performanceQuantiles,
  requestBodySent: performanceQuantiles,
  requestSize: performanceQuantiles,
  inputTokens: performanceQuantiles,
  thinkingTokens: performanceQuantiles,
  visibleTokens: performanceQuantiles,
  visibleTokensPerSecond: z.number().nullable(),
  thinkingShare: z.number().nullable(),
  cacheHitRate: z.number().nullable(),
})
const performanceTokenTotals = inbound({
  inputTokens: z.number(),
  outputTokens: z.number(),
  thinkingTokens: z.number().nullable(),
  visibleTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
})
const performanceGroup = inbound({
  key: z.string(),
  providerId: z.number().nullable(),
  requestedModel: z.string().nullable(),
  runtimeType: z.string().nullable(),
  proxyMode: z.enum(['direct', 'http', 'https', 'socks', 'unknown']).nullable(),
  requests: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  successRate: z.number().nullable(),
  firstModelEvent: performanceQuantiles,
  metrics: performanceMetrics,
  requestBytes: z.number(),
  responseBytes: z.number(),
  inputTokens: z.number().default(0),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
})
export const performanceSummaryResponse = inbound({
  since: z.number(),
  until: z.number(),
  timezone: z.string(),
  totals: inbound({
    requests: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    successRate: z.number().nullable(),
    cancelled: z.number().int().nonnegative(),
    dropped: z.number().int().nonnegative(),
    // 单向兼容：新 server 可能收到旧 daemon 响应，缺失按 0。
    observeFailures: z.number().int().nonnegative().default(0),
    otherRequests: z.number().int().nonnegative(),
  }),
  firstModelEvent: performanceQuantiles,
  metrics: performanceMetrics,
  tokens: performanceTokenTotals,
  traffic: inbound({
    requestBytes: z.number(),
    responseBytes: z.number(),
    requestHeaderBytes: z.number(),
    responseHeaderBytes: z.number(),
    averageRequestBytes: z.number().nullable(),
  }),
  compression: z.record(z.string(), z.number().int().nonnegative()),
  byModel: z.array(performanceGroup),
  byRuntime: z.array(performanceGroup),
  byProxy: z.array(performanceGroup),
  problemBreakdown: z
    .array(
      inbound({
        outcome: z.enum([
          'completed',
          'httpError',
          'networkError',
          'timeout',
          'cancelled',
          'streamError',
          'contentFilter',
        ]),
        errorClass: z.string().nullable(),
        count: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  trend: z.array(
    inbound({
      bucketStart: z.number(),
      requests: z.number().int().nonnegative(),
      failures: z.number().int().nonnegative(),
      firstOutputP50: z.number().nullable(),
    }),
  ),
})
const performanceRecord = inbound({
  id: z.number().int(),
  startedAt: z.number(),
  sessionId: z.number(),
  taskId: z.number().nullable(),
  agentId: z.number().nullable(),
  runtimeType: z.string(),
  providerId: z.number().nullable(),
  modelApi: z.string().nullable(),
  requestedModel: z.string().nullable(),
  responseModel: z.string().nullable(),
  endpointClass: z.enum(['anthropic.messages', 'openai.chat', 'openai.responses', 'other']),
  isStream: z.boolean().nullable(),
  upstreamHeadersMs: z.number().nullable(),
  firstBodyByteMs: z.number().nullable(),
  firstModelEventMs: z.number().nullable(),
  firstOutputEventMs: z.number().nullable(),
  generationMs: z.number().nullable(),
  totalMs: z.number().nullable(),
  streamGapMaxMs: z.number().nullable(),
  outcome: z.enum([
    'completed',
    'httpError',
    'networkError',
    'timeout',
    'cancelled',
    'streamError',
    'contentFilter',
  ]),
  httpStatus: z.number().nullable(),
  errorClass: z.string().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cacheReadTokens: z.number().nullable(),
  cacheWriteTokens: z.number().nullable(),
  reasoningTokens: z.number().nullable(),
  visibleOutputBytes: z.number().int().nonnegative(),
  requestBodySentMs: z.number().nullable(),
  requestBytes: z.number(),
  responseBytes: z.number(),
  requestHeaderBytes: z.number(),
  responseHeaderBytes: z.number(),
  responseCompression: z.enum(['none', 'gzip', 'br', 'deflate', 'zstd', 'other']),
  proxyMode: z.enum(['direct', 'http', 'https', 'socks', 'unknown']),
  proxySource: z.string().nullable(),
  requestPath: z.string().nullable(),
  upstreamRequestId: z.string().nullable(),
  timezone: z.string(),
})
export const performanceListResponse = inbound({
  items: z.array(performanceRecord),
  total: z.number().int().nonnegative(),
})

const isolation = z.enum(['cgroup', 'noop'])
const cpu = inbound({ cores: z.number(), throttleRatio: z.number() })
const io = inbound({ readBps: z.number(), writeBps: z.number() })
const memory = inbound({
  currentBytes: z.number(),
  peakBytes: z.number(),
  maxBytes: z.number(),
  oomKilled: z.boolean(),
})
const thermalSensor = inbound({
  id: z.string(),
  category: z.enum([
    'cpu',
    'gpu-edge',
    'gpu-hotspot',
    'nvme',
    'memory',
    'ethernet',
    'wifi',
    'board',
    'peripheral',
  ]),
  source: z.enum(['hwmon', 'thermal-zone']),
  driver: z.string(),
  label: z.string(),
  inputMillicelsius: z.number().int().nullable(),
  warningMillicelsius: z.number().int().positive(),
  criticalMillicelsius: z.number().int().positive(),
  status: z.enum(['normal', 'warning', 'critical', 'unknown']),
  hardware: inbound({
    maxMillicelsius: z.number().int().nullable(),
    criticalMillicelsius: z.number().int().nullable(),
    alarm: z.boolean().nullable(),
  }),
  error: z.string().nullable(),
})
export const resourceResponse = inbound({
  isolation,
  fallbackReason: z.string().nullable(),
  // 老 Daemon 不返回该字段：缺省表示整机内存不可用，不能整体判失败。
  systemMemory: inbound({
    totalBytes: z.number().int().nonnegative(),
    availableBytes: z.number().int().nonnegative(),
    usedPercent: z.number().min(0).max(100),
  }).optional(),
  // 老 Daemon 不返回该字段：缺省表示宿主 CPU 使用率不可用，不能整体判失败。
  systemCpu: inbound({
    cores: z.number().int().positive(),
    usedPercent: z.number().min(0).max(100),
  }).optional(),
  // 老 Daemon 不返回该字段：缺省表示任务目录清理观测不可用，不能整体判失败。
  taskCleanup: inbound({
    status: z.enum(['ok', 'blocked', 'unavailable']),
    pendingCount: z.number().int().nonnegative(),
    oldestPendingAgeMs: z.number().int().nonnegative().nullable(),
    lastRunAt: z.number().int().nonnegative().nullable(),
    lastSuccessAt: z.number().int().nonnegative().nullable(),
    reasonCode: z.string().nullable(),
    reasonMessage: z.string().nullable(),
  }).optional(),
  guard: inbound({
    psi: inbound({
      memory: z.enum(['ok', 'warning', 'critical', 'unavailable']),
      io: z.enum(['ok', 'warning', 'critical', 'unavailable']),
    }),
    limits: inbound({
      cpuCores: z.number(),
      memoryHighBytes: z.number(),
      memoryMaxBytes: z.number(),
    }),
  }),
  disk: z.discriminatedUnion('status', [
    inbound({
      status: z.enum(['ok', 'warning', 'critical']),
      path: z.string(),
      totalBytes: z.number(),
      availableBytes: z.number(),
      usedBytes: z.number(),
      warningPercent: z.number(),
      blockPercent: z.number(),
      usedPercent: z.number(),
    }),
    inbound({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
  ]),
  btrfs: inbound({
    health: z.discriminatedUnion('status', [
      inbound({
        status: z.enum(['ok', 'warning', 'critical']),
        path: z.string(),
        metadataRunway: inbound({
          chunks: nonnegative,
          currentChunks: nonnegative,
          expandableChunks: z.number().int().nonnegative(),
          chunkSizeBytes: z.number().positive(),
          warningChunks: z.number().positive(),
          criticalChunks: z.number().positive(),
        }),
      }),
      inbound({
        status: z.literal('not_btrfs'),
        path: z.string(),
        filesystemType: z.string().optional(),
      }),
      inbound({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
    ]),
  }),
  thermal: inbound({ sensors: z.array(thermalSensor) }),
  activeSessionCount: z.number(),
  sessions: z.array(
    inbound({
      sessionId: z.number().int().positive(),
      taskId: z.number().int().positive(),
      agentId: z.number().int().positive(),
      runtimeType: z.string(),
      taskTitle: z.string().nullable(),
      agentName: z.string().nullable(),
      isolation,
      cpu: inbound({ cores: z.number(), quotaCores: z.number(), throttleRatio: z.number() }),
      memory,
      io,
      pids: inbound({ current: z.number(), max: z.number() }),
      breaker: inbound({
        state: z.enum(['normal', 'interrupted']),
        dimension: z.string().nullable(),
        since: z.number().nullable(),
      }),
      activity: inbound({
        // 旧 Daemon 发横线值（turn-running / turn-error），在这里一处归一成 snake；
        // Webapp 只认 snake，下个版本删除横线兼容。
        status: z
          .enum([
            'preparing',
            'opening',
            'idle',
            'turn_running',
            'turn_error',
            'background_running',
            'closing',
            'turn-running',
            'turn-error',
          ])
          .nullable()
          .transform((value) => {
            if (value === 'turn-running') return 'turn_running' as const
            if (value === 'turn-error') return 'turn_error' as const
            return value
          }),
        runtimeOutputAgeMs: z.number().nullable(),
        turnAgeMs: z.number().nullable(),
        idleDeadlineMs: z.number().nullable(),
      }),
    }),
  ),
  heavyWorkloads: z.array(
    inbound({
      name: z.string(),
      alive: z.boolean(),
      pidsCurrent: z.number(),
      pidsMax: z.number(),
      memory,
      cpu,
      io,
    }),
  ),
})

export const agentSelfTestResponse = strict({
  ok: z.literal(true),
  agentComment: z.string().min(1),
  durationMs: z.number().positive(),
  taskId: z.number().int().positive(),
  sessionId: z.number().int().positive(),
  commentObserved: z.literal(true),
  turnCompleted: z.literal(true),
  terminalClosed: z.literal(true),
  statusAcked: z.literal(true),
  relayDrained: z.literal(true),
})
