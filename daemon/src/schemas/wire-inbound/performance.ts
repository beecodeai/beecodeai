import { z } from 'zod'

/** 观测查询时间窗与过滤条件；Daemon 只统计模型调用 endpoint。 */
export const PerformanceSummaryParamsSchema = z
  .object({
    since: z.number().int().nonnegative(),
    until: z.number().int().positive(),
    sessionId: z.number().int().positive().optional(),
    taskId: z.number().int().positive().optional(),
    providerId: z.number().int().positive().optional(),
    runtimeType: z.string().min(1).max(100).optional(),
    modelKey: z.string().min(1).max(300).optional(),
    proxyMode: z.enum(['direct', 'http', 'https', 'socks', 'unknown']).optional(),
    bucket: z.enum(['hour', 'day']).optional(),
  })
  .strict()

export const PerformanceListParamsSchema = PerformanceSummaryParamsSchema.extend({
  limit: z.number().int().positive().max(500).optional(),
  offset: z.number().int().nonnegative().optional(),
  order: z.enum(['recent', 'impact']).optional(),
  /** 只保留模型调用 endpoint；默认 false（additive，保持旧行为）。 */
  modelOnly: z.boolean().optional(),
  /** 只保留非 completed（含 cancelled）；默认 false。 */
  problemOnly: z.boolean().optional(),
}).strict()
