import { z } from 'zod'

const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict()
const nonnegative = z.number().nonnegative()

export const runtimeModelsResponse = strict({
  supported: z.boolean(),
  loggedIn: z.boolean(),
  account: strict({ email: z.string().optional(), organization: z.string().optional() }).nullable(),
  models: z.array(
    strict({ value: z.string(), displayName: z.string(), description: z.string() }),
  ),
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
    changes: z.array(strict({ code: z.string(), path: z.string(), oldPath: z.string().optional() })),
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
  error: strict({ code: z.string(), message: z.string(), http_status: z.number().int().optional() }).optional(),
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
      strict({ source: z.enum(['claude', 'codex']), status: z.literal('error'), error: z.string() }),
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

const isolation = strict({
  mode: z.enum(['cgroup-v2', 'noop']),
  memory: z.boolean(),
  cpu: z.boolean(),
  io: z.boolean(),
  pids: z.boolean(),
  systemd_scope: z.boolean().nullable(),
})
const cpu = strict({ cores: nonnegative, throttle_ratio: z.number().min(0).max(1) })
const io = strict({ read_bps: nonnegative, write_bps: nonnegative })
const memory = strict({
  current_bytes: nonnegative,
  peak_bytes: nonnegative,
  max_bytes: nonnegative,
  oom_killed: z.boolean(),
})
export const resourceResponse = strict({
  isolation,
  fallback_reason: z.string().nullable(),
  guard: strict({
    psi: strict({ memory: z.string(), io: z.string() }),
    limits: strict({ cpu_cores: nonnegative, memory_high_bytes: nonnegative, memory_max_bytes: nonnegative }),
  }),
  disk: z.union([
    strict({
      status: z.enum(['ok', 'warning', 'critical']),
      path: z.string(),
      total_bytes: nonnegative,
      available_bytes: nonnegative,
      used_bytes: nonnegative,
      warning_percent: nonnegative,
      block_percent: nonnegative,
      used_percent: nonnegative,
    }),
    strict({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
  ]),
  btrfs: strict({
    health: z.union([
      strict({
        status: z.enum(['ok', 'warning', 'critical']),
        path: z.string(),
        metadata_runway: strict({
          chunks: nonnegative,
          current_chunks: nonnegative,
          expandable_chunks: nonnegative,
          chunk_size_bytes: nonnegative,
          warning_chunks: nonnegative,
          critical_chunks: nonnegative,
        }),
      }),
      strict({ status: z.literal('not_btrfs'), path: z.string() }),
      strict({ status: z.literal('unavailable'), path: z.string(), error: z.string() }),
    ]),
    subvolumes: z.union([
      strict({ status: z.literal('ok'), total: nonnegative, task: nonnegative, nested: nonnegative, expired_closed: nonnegative }),
      strict({ status: z.literal('unavailable'), error: z.string() }),
    ]),
  }),
  thermal: strict({ sensors: z.array(strict({ label: z.string(), temp_c: z.number(), critical_c: z.number().nullable() })) }),
  active_session_count: z.number().int().nonnegative(),
  sessions: z.array(
    strict({
      session_id: z.string(),
      task_id: z.string(),
      agent_id: z.string(),
      runtime_type: z.string(),
      task_title: z.string().nullable(),
      agent_display_name: z.string().nullable(),
      isolation,
      cpu: strict({ cores: nonnegative, quota_cores: nonnegative, throttle_ratio: z.number().min(0).max(1) }),
      memory,
      io,
      pids: strict({ current: nonnegative, max: nonnegative }),
      breaker: strict({ state: z.string(), dimension: z.string().nullable(), since: z.number().nullable() }),
    }),
  ),
  heavy_workloads: z.array(
    strict({
      name: z.string(), alive: z.boolean(), pids_current: nonnegative, pids_max: nonnegative,
      memory, cpu, io,
    }),
  ),
})
