import { parseInbound } from '../api-helpers'
import { emptyPerformanceSummary, type PerformanceStore } from '../model-performance/store'
import type { PerformanceListQuery, PerformanceQuery } from '../model-performance/types'
import type { RpcHandler } from '../rpc'
import {
  PerformanceListParamsSchema,
  PerformanceSummaryParamsSchema,
} from '../schemas/wire-inbound/performance'
import {
  PerformanceListSchema,
  PerformanceSummarySchema,
} from '../schemas/wire-outbound/performance'

/** store 未创建（无 Provider 开启）= 正常空态，不是错误；getter 以适配惰性启动。 */
export interface PerformanceHandlerDependencies {
  store(): PerformanceStore | null
  droppedCount(): number
  observeFailuresCount(): number
}

export function createPerformanceSummaryHandler(
  dependencies: PerformanceHandlerDependencies | undefined,
): RpcHandler<Record<string, unknown>, unknown> {
  return async (_ctx, raw) => {
    const params = parseInbound(
      'daemon/runtime/modelPerformanceSummary',
      PerformanceSummaryParamsSchema,
      raw,
    )
    const query: PerformanceQuery = {
      since: params.since,
      until: params.until,
      ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
      ...(params.taskId === undefined ? {} : { taskId: params.taskId }),
      ...(params.providerId === undefined ? {} : { providerId: params.providerId }),
      ...(params.runtimeType === undefined ? {} : { runtimeType: params.runtimeType }),
      ...(params.modelKey === undefined ? {} : { modelKey: params.modelKey }),
      ...(params.proxyMode === undefined ? {} : { proxyMode: params.proxyMode }),
      ...(params.bucket === undefined ? {} : { bucket: params.bucket }),
    }
    const store = dependencies?.store()
    const dropped = dependencies?.droppedCount() ?? 0
    const observeFailures = dependencies?.observeFailuresCount() ?? 0
    let result: unknown
    try {
      result = store
        ? store.summary(query, dropped, observeFailures)
        : emptyPerformanceSummary(query, dropped, observeFailures)
    } catch (error) {
      console.error(`[performance] summary query failed: ${String(error)}`)
      result = emptyPerformanceSummary(query, dropped, observeFailures)
    }
    return PerformanceSummarySchema.parse(result)
  }
}

export function createPerformanceListHandler(
  dependencies: PerformanceHandlerDependencies | undefined,
): RpcHandler<Record<string, unknown>, unknown> {
  return async (_ctx, raw) => {
    const params = parseInbound(
      'daemon/runtime/modelPerformanceList',
      PerformanceListParamsSchema,
      raw,
    )
    const query: PerformanceListQuery = {
      since: params.since,
      until: params.until,
      limit: params.limit ?? 100,
      ...(params.offset === undefined ? {} : { offset: params.offset }),
      ...(params.order === undefined ? {} : { order: params.order }),
      ...(params.modelOnly === undefined ? {} : { modelOnly: params.modelOnly }),
      ...(params.problemOnly === undefined ? {} : { problemOnly: params.problemOnly }),
      ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
      ...(params.taskId === undefined ? {} : { taskId: params.taskId }),
      ...(params.providerId === undefined ? {} : { providerId: params.providerId }),
      ...(params.runtimeType === undefined ? {} : { runtimeType: params.runtimeType }),
      ...(params.modelKey === undefined ? {} : { modelKey: params.modelKey }),
      ...(params.proxyMode === undefined ? {} : { proxyMode: params.proxyMode }),
    }
    const listStore = dependencies?.store()
    let result: unknown
    try {
      result = listStore ? listStore.list(query) : { items: [], total: 0 }
    } catch (error) {
      console.error(`[performance] list query failed: ${String(error)}`)
      result = { items: [], total: 0 }
    }
    return PerformanceListSchema.parse(result)
  }
}
