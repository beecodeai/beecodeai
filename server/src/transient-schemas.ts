import { z } from 'zod'

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict()
const nonnegative = z.number().nonnegative()

export const runtimeModelsResponse = strict({
  supported: z.boolean(),
  loggedIn: z.boolean(),
  account: strict({ email: z.string().optional(), organization: z.string().optional() }).nullable(),
  models: z.array(strict({ value: z.string(), displayName: z.string(), description: z.string() })),
  emptyMessage: z.string(),
})
export const interruptResponse = strict({ interrupted: z.literal(true) })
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
  protocol: z.enum(['anthropic', 'openai']),
  model: z.string().nullable(),
  status: z.enum(['success', 'failed', 'skipped']),
  latency_ms: nonnegative,
  reply: z.string().optional(),
  error: strict({
    code: z.string(),
    message: z.string(),
    http_status: z.number().int().optional(),
  }).optional(),
})
export const providerSelfTestResponse = strict({ results: z.array(providerSelfTestResult) })
export const agentSelfTestResponse = strict({
  ok: z.boolean(),
  agent_comment: z.string().optional(),
  error: z.string().optional(),
  duration_ms: nonnegative,
  task_id: z.string().optional(),
  session_id: z.string().optional(),
})
const tokenUsage = {
  input_tokens: nonnegative,
  output_tokens: nonnegative,
  cache_read_tokens: nonnegative,
  cache_creation_tokens: nonnegative,
  total_tokens: nonnegative,
  cache_hit_rate: z.number().min(0).max(1).nullable(),
}
export const usageResponse = strict({
  generated_at: z.number().int().nonnegative(),
  duration_ms: z.number().int().nonnegative(),
  since: z.string(),
  until: z.string(),
  timezone: z.string(),
  ccusage_version: z.string(),
  sources: z.array(
    z.discriminatedUnion('status', [
      strict({
        source: z.enum(['claude', 'codex']),
        status: z.literal('ok'),
        totals: strict(tokenUsage),
        daily: z.array(strict({ ...tokenUsage, date: z.string() })),
        models: z.array(strict({ ...tokenUsage, model: z.string() })),
      }),
      strict({
        source: z.enum(['claude', 'codex']),
        status: z.literal('error'),
        error: z.string(),
      }),
    ]),
  ),
  task_usage: z.array(
    strict({
      ...tokenUsage,
      task_id: z.string(),
      task_title: z.string(),
      agent_id: z.string(),
      agent_display_name: z.string(),
      runtime_type: z.string(),
      session_count: z.number().int().nonnegative(),
    }),
  ),
  attribution: strict({
    matched_sessions: z.number().int().nonnegative(),
    total_sessions: z.number().int().nonnegative(),
    matched_tokens: nonnegative,
    total_session_tokens: nonnegative,
    session_token_coverage: z.number().min(0).max(1).nullable(),
  }),
})
export const runtimeInfoResponse = strict({
  runtimeInfos: z.array(
    strict({
      type: z.string(),
      name: z.string(),
      supportsBuiltinModels: z.boolean(),
      registered: z.boolean(),
      version: z.string().optional(),
    }),
  ),
})

const isolation = z.enum(['cgroup', 'noop'])
const cpu = strict({ cores: z.number(), throttle_ratio: z.number() })
const io = strict({ read_bps: z.number(), write_bps: z.number() })
const memory = strict({
  current_bytes: z.number(),
  peak_bytes: z.number(),
  max_bytes: z.number(),
  oom_killed: z.boolean(),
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
  input_millicelsius: z.number().int().nullable(),
  warning_millicelsius: z.number().int().positive(),
  critical_millicelsius: z.number().int().positive(),
  status: z.enum(['normal', 'warning', 'critical', 'unknown']),
  hardware: strict({
    max_millicelsius: z.number().int().nullable(),
    critical_millicelsius: z.number().int().nullable(),
    alarm: z.boolean().nullable(),
  }),
  error: z.string().nullable(),
})
export const resourceResponse = strict({
  isolation,
  fallback_reason: z.string().nullable(),
  guard: strict({
    psi: strict({
      memory: z.enum(['ok', 'warning', 'critical']),
      io: z.enum(['ok', 'warning', 'critical']),
    }),
    limits: strict({
      cpu_cores: z.number(),
      memory_high_bytes: z.number(),
      memory_max_bytes: z.number(),
    }),
  }),
  disk: z.discriminatedUnion('status', [
    strict({
      status: z.enum(['ok', 'warning', 'critical']),
      path: z.string(),
      total_bytes: z.number(),
      available_bytes: z.number(),
      used_bytes: z.number(),
      warning_percent: z.number(),
      block_percent: z.number(),
      used_percent: z.number(),
    }),
    strict({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
  ]),
  btrfs: strict({
    health: z.discriminatedUnion('status', [
      strict({
        status: z.enum(['ok', 'warning', 'critical']),
        path: z.string(),
        metadata_runway: strict({
          chunks: nonnegative,
          current_chunks: nonnegative,
          expandable_chunks: z.number().int().nonnegative(),
          chunk_size_bytes: z.number().positive(),
          warning_chunks: z.number().positive(),
          critical_chunks: z.number().positive(),
        }),
      }),
      strict({ status: z.literal('not_btrfs'), path: z.string() }),
      strict({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
    ]),
    subvolumes: z.discriminatedUnion('status', [
      strict({
        status: z.literal('ok'),
        total: z.number().int().nonnegative(),
        task: z.number().int().nonnegative(),
        nested: z.number().int().nonnegative(),
        expired_closed: z.number().int().nonnegative(),
      }),
      strict({ status: z.literal('unavailable'), error: z.string() }),
    ]),
  }),
  thermal: strict({ sensors: z.array(thermalSensor) }),
  active_session_count: z.number(),
  sessions: z.array(
    strict({
      session_id: z.string(),
      task_id: z.string(),
      agent_id: z.string(),
      runtime_type: z.string(),
      task_title: z.string().nullable(),
      agent_display_name: z.string().nullable(),
      isolation,
      cpu: strict({ cores: z.number(), quota_cores: z.number(), throttle_ratio: z.number() }),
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
        runtime_output_age_ms: z.number().nullable(),
        turn_age_ms: z.number().nullable(),
        idle_deadline_ms: z.number().nullable(),
      }),
    }),
  ),
  heavy_workloads: z.array(
    strict({
      name: z.string(),
      alive: z.boolean(),
      pids_current: z.number(),
      pids_max: z.number(),
      memory,
      cpu,
      io,
    }),
  ),
})
