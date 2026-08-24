import { z } from 'zod'
import { ACCEPTANCE_PROFILES, AcceptanceTargetSchema } from './acceptance-contract.js'
import type { AcceptanceService } from './acceptance-service.js'
import { IdSchema, parse, type Register } from './business-shared.js'
import type { HandlerCtx, RpcHandler } from './rpc.js'

const startInput = z
  .object({
    profile: z.enum(ACCEPTANCE_PROFILES),
    rounds: z.union([z.literal(1), z.literal(2)]),
    targets: z.array(AcceptanceTargetSchema).min(1),
  })
  .strict()
const runInput = z.object({ runId: IdSchema }).strict()
const listInput = z
  .object({
    limit: z.number().int().min(1).max(100).optional(),
    before: z
      .object({ createdAt: z.number().int().nonnegative(), id: IdSchema })
      .strict()
      .optional(),
  })
  .strict()

function service(ctx: HandlerCtx): AcceptanceService {
  return (ctx.deps as typeof ctx.deps & { acceptance: AcceptanceService }).acceptance
}

const start: RpcHandler = async (ctx, raw) =>
  service(ctx).start(parse(startInput, raw), ctx.requestId)
const status: RpcHandler = async (ctx, raw) => service(ctx).status(parse(runInput, raw).runId)
const cancel: RpcHandler = async (ctx, raw) => service(ctx).cancel(parse(runInput, raw).runId)
const getReport: RpcHandler = async (ctx, raw) => service(ctx).getReport(parse(runInput, raw).runId)
const listRuns: RpcHandler = async (ctx, raw) => {
  const input = parse(listInput, raw)
  return service(ctx).listRuns(input.limit, input.before)
}

export function registerAcceptanceRoutes(register: Register): void {
  for (const [method, handler] of Object.entries({
    'acceptance/start': start,
    'acceptance/status': status,
    'acceptance/cancel': cancel,
    'acceptance/getReport': getReport,
    'acceptance/listRuns': listRuns,
  }))
    register(method, handler)
}
