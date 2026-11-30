import { parseInbound } from '../api-helpers'
import { type DrizzleDb, getDatabase } from '../db/database'
import { listUsageSessionBindings } from '../db/session-checkpoints'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  CcusageInstallParamsSchema,
  CcusageStatusParamsSchema,
  UsageGenerateParamsSchema,
} from '../schemas/wire-inbound/usage'
import type { ToolInstallResponse } from '../schemas/wire-outbound/runtime'
import {
  type CcusageStatusOut,
  CcusageStatusSchema,
  type UsageReportOut,
  UsageReportSchema,
} from '../schemas/wire-outbound/usage'
import { CCUSAGE_SOURCES, CCUSAGE_VERSION, createCcusageRunner } from '../services/ccusage-runner'
import { createCodeBuddyUsageCollector } from '../services/codebuddy-usage'
import { createDeepSeekHarnessUsageCollector } from '../services/deepseekharness-usage'
import { createMimoUsageCollector } from '../services/mimo-usage'
import { getToolInstaller } from '../services/tool-installer'
import {
  type GenerateUsageDependencies,
  type GenerateUsageParams,
  generateUsageReport,
  type LocalUsageSession,
  type UsageCommandRunner,
  type UsageReport,
} from '../services/usage-report'

interface UsageHandlerDependencies {
  getDatabase(): DrizzleDb
  listSessions(db: DrizzleDb): LocalUsageSession[]
  generateReport: (
    params: GenerateUsageParams,
    dependencies: GenerateUsageDependencies,
  ) => Promise<UsageReport>
  runCommand: UsageCommandRunner
  nativeCollectors?: GenerateUsageDependencies['nativeCollectors']
}

export function createUsageGenerateHandler(
  dependencies: UsageHandlerDependencies,
): RpcHandler<Record<string, unknown>, UsageReportOut> {
  let inFlight: { days: 7 | 14 | 30; promise: Promise<UsageReportOut> } | null = null

  return async (_ctx, rawParams) => {
    const params = parseInbound('daemon/runtime/usage', UsageGenerateParamsSchema, rawParams)
    if (inFlight) {
      if (inFlight.days === params.days) return inFlight.promise
      throw new RpcError('UsageGenerationInProgress', '另一项用量统计正在生成，请稍后重试')
    }

    const promise = dependencies
      .generateReport(
        { days: params.days, timezone: 'Asia/Shanghai' },
        {
          runCommand: dependencies.runCommand,
          nativeCollectors: dependencies.nativeCollectors ?? {
            deepseekharness: createDeepSeekHarnessUsageCollector(),
            codebuddy: createCodeBuddyUsageCollector(),
            mimocode: createMimoUsageCollector(),
          },
          sessions: dependencies.listSessions(dependencies.getDatabase()),
          sources: [...CCUSAGE_SOURCES, 'deepseekharness', 'codebuddy', 'mimocode'],
          tasks: [],
          agents: [],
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
  listSessions: listUsageSessionBindings,
  generateReport: generateUsageReport,
  runCommand: createCcusageRunner(),
})

export const handleCcusageStatus: RpcHandler<Record<string, unknown>, CcusageStatusOut> = async (
  _ctx,
  rawParams,
) => {
  parseInbound('daemon/usage/ccusageStatus', CcusageStatusParamsSchema, rawParams)
  return CcusageStatusSchema.parse(await getToolInstaller().status('ccusage'))
}

export const handleCcusageInstall: RpcHandler<
  Record<string, unknown>,
  ToolInstallResponse
> = async (_ctx, rawParams) => {
  parseInbound('daemon/usage/ccusageInstall', CcusageInstallParamsSchema, rawParams)
  return { installing: getToolInstaller().install('ccusage').installing }
}
