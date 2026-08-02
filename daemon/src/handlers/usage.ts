import { parseInbound } from '../api-helpers'
import { listAgents } from '../db/agents'
import { type DrizzleDb, getDatabase } from '../db/database'
import { listSessions } from '../db/sessions'
import { listTasks } from '../db/tasks'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import { UsageGenerateParamsSchema } from '../schemas/wire-inbound/usage'
import { type UsageReportOut, UsageReportSchema } from '../schemas/wire-outbound/usage'
import { CCUSAGE_VERSION, createCcusageRunner } from '../services/ccusage-runner'
import {
  type GenerateUsageDependencies,
  type GenerateUsageParams,
  generateUsageReport,
  type UsageCommandRunner,
  type UsageReport,
} from '../services/usage-report'

interface UsageHandlerDependencies {
  getDatabase: () => DrizzleDb
  listSessions: typeof listSessions
  listTasks: typeof listTasks
  listAgents: typeof listAgents
  generateReport: (
    params: GenerateUsageParams,
    dependencies: GenerateUsageDependencies,
  ) => Promise<UsageReport>
  runCommand: UsageCommandRunner
}

export function createUsageGenerateHandler(
  dependencies: UsageHandlerDependencies,
): RpcHandler<Record<string, unknown>, UsageReportOut> {
  let inFlight: { days: 7 | 14 | 30; promise: Promise<UsageReportOut> } | null = null

  return async (_ctx, rawParams) => {
    const params = parseInbound('usage/generate', UsageGenerateParamsSchema, rawParams)
    if (inFlight) {
      if (inFlight.days === params.days) return inFlight.promise
      throw new RpcError('UsageGenerationInProgress', '另一项用量统计正在生成，请稍后重试')
    }

    const db = dependencies.getDatabase()
    const promise = dependencies
      .generateReport(
        { days: params.days, timezone: 'Asia/Shanghai' },
        {
          runCommand: dependencies.runCommand,
          sessions: dependencies.listSessions(db),
          tasks: dependencies.listTasks(db),
          agents: dependencies.listAgents(db),
          ccusageVersion: CCUSAGE_VERSION,
        },
      )
      .then((report) => UsageReportSchema.parse(report))
      .finally(() => {
        inFlight = null
      })
    inFlight = { days: params.days, promise }
    return promise
  }
}

export const handleUsageGenerate = createUsageGenerateHandler({
  getDatabase,
  listSessions,
  listTasks,
  listAgents,
  generateReport: generateUsageReport,
  runCommand: createCcusageRunner(),
})
