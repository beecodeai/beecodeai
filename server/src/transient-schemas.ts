import { z } from 'zod'
import { MANAGED_RUNTIME_TYPES } from './schemas/runtime-types.js'

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict()
const nonnegative = z.number().nonnegative()

const builtinModelsResponse = strict({
  supported: z.boolean(),
  loggedIn: z.boolean(),
  account: strict({ email: z.string().optional(), organization: z.string().optional() }).nullable(),
  items: z.array(strict({ value: z.string(), displayName: z.string(), description: z.string() })),
  emptyMessage: z.string(),
})
export const agentModelOptionsResponse = strict({
  modelApis: z.array(z.enum(['anthropic.messages', 'openai.chat', 'openai.responses'])),
  // 老 Daemon 不返回该字段：缺省即无推荐（不是失败）。
  recommendedModelApi: z
    .enum(['anthropic.messages', 'openai.chat', 'openai.responses'])
    .nullable()
    .optional(),
  builtinModels: builtinModelsResponse,
  reasoningEfforts: z.array(z.string().nullable()),
  // 老 Daemon 不返回该字段：缺省即「该 runtime 没有工具模式候选」，不能整体判失败。
  toolsModes: z.array(z.enum(['native', 'ptc'])).optional(),
})
export const codeBuddyAuthStartResponse = strict({
  attemptId: z.string().uuid(),
  authUrl: z.url(),
  expiresAt: z.number().int().positive(),
})
export const codeBuddyAuthStatusResponse = strict({
  status: z.enum(['pending', 'succeeded', 'failed', 'expired']),
  error: z.string().optional(),
})
export const codeBuddyAuthCancelResponse = strict({ cancelled: z.boolean() })
export const interruptResponse = strict({ interrupted: z.literal(true) })

const sessionCheckpointResponse = strict({
  runtimeType: z.enum(MANAGED_RUNTIME_TYPES).nullable(),
  runtimeSessionId: z.string().nullable(),
  lastConsumedEventId: z.number().int().nonnegative(),
  taskId: z.number().int().positive().nullable(),
  agentId: z.number().int().positive().nullable(),
}).nullable()

export const sessionStatusItemResponse = z.discriminatedUnion('runtimePresent', [
  strict({
    sessionId: z.number().int().positive(),
    runtimePresent: z.literal(true),
    lastStatus: z.enum(['idle', 'turn_running', 'turn_error']),
    workdir: z.string().min(1),
    checkpoint: sessionCheckpointResponse,
  }),
  strict({
    sessionId: z.number().int().positive(),
    runtimePresent: z.literal(false),
    lastStatus: z.enum(['not_running', 'preparing', 'ended', 'failed']),
    endedAt: z.number().optional(),
    endedReason: z.string().optional(),
    checkpoint: sessionCheckpointResponse,
  }),
])
export const sessionStatusResponse = strict({ sessions: z.array(sessionStatusItemResponse) })
export const gitStatusResponse = z.discriminatedUnion('status', [
  strict({
    status: z.literal('git'),
    branch: z.discriminatedUnion('kind', [
      strict({ kind: z.literal('branch'), name: z.string() }),
      strict({ kind: z.literal('detached'), oid: z.string() }),
      strict({ kind: z.literal('unborn'), name: z.string() }),
    ]),
    isClean: z.boolean(),
    changes: z.array(
      strict({ code: z.string(), path: z.string(), oldPath: z.string().optional() }),
    ),
  }),
  strict({ status: z.literal('not_git') }),
  strict({
    status: z.literal('error'),
    reason: z.enum(['timeout', 'output_limit', 'git_not_found', 'command_failed']),
    message: z.string(),
  }),
])
const contextPayload = strict({
  contextWindow: nonnegative,
  tokensUsed: nonnegative,
  usagePercent: nonnegative,
  tokensLeft: nonnegative,
  model: z.string().optional(),
  source: z.string().optional(),
})
const runtimeFact = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion('status', [
    strict({
      status: z.literal('available'),
      value,
      source: z.string(),
      observedAt: z.number(),
    }),
    strict({
      status: z.literal('unavailable'),
      reason: z.enum(['sdk_not_supported', 'no_data']),
      message: z.string(),
    }),
  ])
export const sessionRuntimeInfoResponse = strict({
  runtime: z.string(),
  context: runtimeFact(
    strict({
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
  strict({
    status: z.literal('available'),
    level: z.enum(['full', 'basic']),
    usage: contextPayload,
    runtime: z.string(),
  }),
  strict({
    status: z.literal('unavailable'),
    reason: z.enum(['sdk_not_supported', 'no_data']),
    message: z.string(),
    detail: z.string().optional(),
    runtime: z.string(),
  }),
])
const providerSelfTestResult = strict({
  modelApi: z.enum(['anthropic.messages', 'openai.chat', 'openai.responses']),
  modelId: z.string(),
  status: z.enum(['success', 'failed']),
  latencyMs: nonnegative,
  reply: z.string().optional(),
  error: strict({
    code: z.string(),
    message: z.string(),
    stack: z.string().optional(),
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
export const usageResponse = strict({
  generatedAt: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  since: z.string(),
  until: z.string(),
  timezone: z.string(),
  ccusageVersion: z.string(),
  sources: z.array(
    z.discriminatedUnion('status', [
      strict({
        source: usageSource,
        status: z.literal('ok'),
        totals: strict(tokenUsage),
        daily: z.array(
          strict({
            ...tokenUsage,
            date: z.string(),
            callCount: z.number().int().nonnegative().optional(),
          }),
        ),
        models: z.array(strict({ ...tokenUsage, model: z.string() })),
        callCount: z.number().int().nonnegative().optional(),
      }),
      strict({
        source: usageSource,
        status: z.literal('unavailable'),
      }),
      strict({
        source: usageSource,
        status: z.literal('error'),
        error: z.string(),
      }),
    ]),
  ),
  taskUsage: z.array(
    strict({
      ...tokenUsage,
      taskId: z.number().int().positive(),
      taskTitle: z.string(),
      agentId: z.number().int().positive(),
      agentName: z.string(),
      runtimeType: z.string(),
      sessionCount: z.number().int().nonnegative(),
    }),
  ),
  attribution: strict({
    matchedSessions: z.number().int().nonnegative(),
    totalSessions: z.number().int().nonnegative(),
    matchedTokens: nonnegative,
    totalSessionTokens: nonnegative,
    sessionTokenCoverage: z.number().min(0).max(1).nullable(),
  }),
  warnings: z.array(z.string()).optional(),
})
/**
 * daemon 入站（宽进）：Server 不再使用展示名，但老 daemon 仍可能带 name，
 * 保留为可选字段以通过 strict 校验，出站时丢弃。
 */
export const runtimeInfoResponse = strict({
  items: z.array(
    strict({
      type: z.string(),
      name: z.string().optional(),
      supportsBuiltinModels: z.boolean(),
      included: z.boolean(),
      deliveryLevel: z.enum(['required', 'bestEffort']),
      execution: z.enum(['embedded', 'externalProduct']),
      registered: z.boolean(),
      availability: z.enum(['available', 'unavailable']),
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
    }),
  ),
})
/** 客户端出站（严出）：name 必填，仅为旧客户端兼容（新 Web 不读该字段）。 */
export const runtimeInfoClientResponse = strict({
  items: z.array(
    strict({
      type: z.string(),
      name: z.string(),
      supportsBuiltinModels: z.boolean(),
      included: z.boolean(),
      deliveryLevel: z.enum(['required', 'bestEffort']),
      execution: z.enum(['embedded', 'externalProduct']),
      registered: z.boolean(),
      availability: z.enum(['available', 'unavailable']),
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
    }),
  ),
})
export const toolInstallResponse = strict({ installing: z.boolean() })
export const ccusageStatusResponse = strict({
  installable: z.boolean(),
  available: z.boolean(),
  version: z.string().optional(),
  installing: z.boolean(),
  error: z.string().optional(),
})

const performanceQuantiles = strict({
  p50: z.number().nullable(),
  p95: z.number().nullable(),
  p99: z.number().nullable(),
  sampleCount: z.number().int().nonnegative(),
})
const performanceGroup = strict({
  key: z.string(),
  providerId: z.number().nullable(),
  requestedModel: z.string().nullable(),
  runtimeType: z.string().nullable(),
  proxyMode: z.enum(['direct', 'http', 'https', 'socks', 'unknown']).nullable(),
  requests: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  successRate: z.number().nullable(),
  firstModelEvent: performanceQuantiles,
  tokensPerSecond: z.number().nullable(),
  requestBytes: z.number(),
  responseBytes: z.number(),
  inputTokens: z.number().default(0),
  cacheReadTokens: z.number(),
  outputTokens: z.number(),
})
export const performanceSummaryResponse = strict({
  since: z.number(),
  until: z.number(),
  timezone: z.string(),
  totals: strict({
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
  outputSpeed: strict({
    tokensPerSecond: z.number().nullable(),
    sampleCount: z.number().int().nonnegative(),
  }),
  traffic: strict({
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
      strict({
        outcome: z.enum([
          'completed',
          'httpError',
          'networkError',
          'timeout',
          'cancelled',
          'streamError',
        ]),
        errorClass: z.string().nullable(),
        count: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  trend: z.array(
    strict({
      bucketStart: z.number(),
      requests: z.number().int().nonnegative(),
      failures: z.number().int().nonnegative(),
      firstModelEventP95: z.number().nullable(),
    }),
  ),
})
const performanceRecord = strict({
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
  ]),
  httpStatus: z.number().nullable(),
  errorClass: z.string().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cacheReadTokens: z.number().nullable(),
  cacheWriteTokens: z.number().nullable(),
  reasoningTokens: z.number().nullable(),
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
export const performanceListResponse = strict({
  items: z.array(performanceRecord),
  total: z.number().int().nonnegative(),
})

const isolation = z.enum(['cgroup', 'noop'])
const cpu = strict({ cores: z.number(), throttleRatio: z.number() })
const io = strict({ readBps: z.number(), writeBps: z.number() })
const memory = strict({
  currentBytes: z.number(),
  peakBytes: z.number(),
  maxBytes: z.number(),
  oomKilled: z.boolean(),
})
const thermalSensor = strict({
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
  hardware: strict({
    maxMillicelsius: z.number().int().nullable(),
    criticalMillicelsius: z.number().int().nullable(),
    alarm: z.boolean().nullable(),
  }),
  error: z.string().nullable(),
})
export const resourceResponse = strict({
  isolation,
  fallbackReason: z.string().nullable(),
  // 老 Daemon 不返回该字段：缺省表示整机内存不可用，不能整体判失败。
  systemMemory: strict({
    totalBytes: z.number().int().nonnegative(),
    availableBytes: z.number().int().nonnegative(),
    usedPercent: z.number().min(0).max(100),
  }).optional(),
  guard: strict({
    psi: strict({
      memory: z.enum(['ok', 'warning', 'critical', 'unavailable']),
      io: z.enum(['ok', 'warning', 'critical', 'unavailable']),
    }),
    limits: strict({
      cpuCores: z.number(),
      memoryHighBytes: z.number(),
      memoryMaxBytes: z.number(),
    }),
  }),
  disk: z.discriminatedUnion('status', [
    strict({
      status: z.enum(['ok', 'warning', 'critical']),
      path: z.string(),
      totalBytes: z.number(),
      availableBytes: z.number(),
      usedBytes: z.number(),
      warningPercent: z.number(),
      blockPercent: z.number(),
      usedPercent: z.number(),
    }),
    strict({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
  ]),
  btrfs: strict({
    health: z.discriminatedUnion('status', [
      strict({
        status: z.enum(['ok', 'warning', 'critical']),
        path: z.string(),
        metadataRunway: strict({
          chunks: nonnegative,
          currentChunks: nonnegative,
          expandableChunks: z.number().int().nonnegative(),
          chunkSizeBytes: z.number().positive(),
          warningChunks: z.number().positive(),
          criticalChunks: z.number().positive(),
        }),
      }),
      strict({ status: z.literal('not_btrfs'), path: z.string() }),
      strict({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
    ]),
  }),
  thermal: strict({ sensors: z.array(thermalSensor) }),
  activeSessionCount: z.number(),
  sessions: z.array(
    strict({
      sessionId: z.number().int().positive(),
      taskId: z.number().int().positive(),
      agentId: z.number().int().positive(),
      runtimeType: z.string(),
      taskTitle: z.string().nullable(),
      agentName: z.string().nullable(),
      isolation,
      cpu: strict({ cores: z.number(), quotaCores: z.number(), throttleRatio: z.number() }),
      memory,
      io,
      pids: strict({ current: z.number(), max: z.number() }),
      breaker: strict({
        state: z.enum(['normal', 'interrupted']),
        dimension: z.string().nullable(),
        since: z.number().nullable(),
      }),
      activity: strict({
        status: z
          .enum(['preparing', 'opening', 'idle', 'turn-running', 'turn-error', 'closing'])
          .nullable(),
        runtimeOutputAgeMs: z.number().nullable(),
        turnAgeMs: z.number().nullable(),
        idleDeadlineMs: z.number().nullable(),
      }),
    }),
  ),
  heavyWorkloads: z.array(
    strict({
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
