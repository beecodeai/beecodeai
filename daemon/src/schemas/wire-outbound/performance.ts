import { z } from 'zod'

const quantilesSchema = z
  .object({
    p50: z.number().nullable(),
    p95: z.number().nullable(),
    p99: z.number().nullable(),
    sampleCount: z.number().int().nonnegative(),
  })
  .strict()

const metricsSchema = z
  .object({
    firstOutput: quantilesSchema,
    requestTotal: quantilesSchema,
    requestBodySent: quantilesSchema,
    requestSize: quantilesSchema,
    inputTokens: quantilesSchema,
    thinkingTokens: quantilesSchema,
    visibleTokens: quantilesSchema,
    visibleTokensPerSecond: z.number().nullable(),
    thinkingShare: z.number().nullable(),
    cacheHitRate: z.number().nullable(),
  })
  .strict()

const tokenTotalsSchema = z
  .object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    thinkingTokens: z.number().nullable(),
    visibleTokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
  })
  .strict()

const groupSchema = z
  .object({
    key: z.string(),
    providerId: z.number().nullable(),
    requestedModel: z.string().nullable(),
    runtimeType: z.string().nullable(),
    proxyMode: z.enum(['direct', 'http', 'https', 'socks', 'unknown']).nullable(),
    requests: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    successRate: z.number().nullable(),
    firstModelEvent: quantilesSchema,
    metrics: metricsSchema,
    requestBytes: z.number(),
    responseBytes: z.number(),
    inputTokens: z.number(),
    cacheReadTokens: z.number(),
    outputTokens: z.number(),
  })
  .strict()

export const PerformanceSummarySchema = z
  .object({
    since: z.number(),
    until: z.number(),
    timezone: z.string(),
    totals: z
      .object({
        requests: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative(),
        successRate: z.number().nullable(),
        cancelled: z.number().int().nonnegative(),
        dropped: z.number().int().nonnegative(),
        observeFailures: z.number().int().nonnegative(),
        otherRequests: z.number().int().nonnegative(),
      })
      .strict(),
    firstModelEvent: quantilesSchema,
    metrics: metricsSchema,
    tokens: tokenTotalsSchema,
    traffic: z
      .object({
        requestBytes: z.number(),
        responseBytes: z.number(),
        requestHeaderBytes: z.number(),
        responseHeaderBytes: z.number(),
        averageRequestBytes: z.number().nullable(),
      })
      .strict(),
    compression: z.record(z.string(), z.number().int().nonnegative()),
    byModel: z.array(groupSchema),
    byRuntime: z.array(groupSchema),
    byProxy: z.array(groupSchema),
    problemBreakdown: z.array(
      z
        .object({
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
        })
        .strict(),
    ),
    trend: z.array(
      z
        .object({
          bucketStart: z.number(),
          requests: z.number().int().nonnegative(),
          failures: z.number().int().nonnegative(),
          firstOutputP50: z.number().nullable(),
        })
        .strict(),
    ),
  })
  .strict()

const performanceRecordSchema = z
  .object({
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
  .strict()

export const PerformanceListSchema = z
  .object({
    items: z.array(performanceRecordSchema),
    total: z.number().int().nonnegative(),
  })
  .strict()
