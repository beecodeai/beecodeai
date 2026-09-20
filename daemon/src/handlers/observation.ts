import { parseInbound } from '../api-helpers'
import type { ObservationStore } from '../observation/store'
import type { ObservationListQuery, ObservationQuery } from '../observation/types'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  ObservationListParamsSchema,
  ObservationSummaryParamsSchema,
} from '../schemas/wire-inbound/observation'
import {
  ObservationListSchema,
  ObservationSummarySchema,
} from '../schemas/wire-outbound/observation'

export interface ObservationHandlerDependencies {
  store: ObservationStore
  droppedCount(): number
}

function requireDependencies(
  dependencies: ObservationHandlerDependencies | undefined,
): ObservationHandlerDependencies {
  if (!dependencies) throw new RpcError('SessionUnavailable', 'observation store is unavailable')
  return dependencies
}

export function createObservationSummaryHandler(
  dependencies: ObservationHandlerDependencies | undefined,
): RpcHandler<Record<string, unknown>, unknown> {
  return async (_ctx, raw) => {
    const resolved = requireDependencies(dependencies)
    const params = parseInbound(
      'daemon/runtime/observationSummary',
      ObservationSummaryParamsSchema,
      raw,
    )
    const query: ObservationQuery = {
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
    return ObservationSummarySchema.parse(resolved.store.summary(query, resolved.droppedCount()))
  }
}

export function createObservationListHandler(
  dependencies: ObservationHandlerDependencies | undefined,
): RpcHandler<Record<string, unknown>, unknown> {
  return async (_ctx, raw) => {
    const resolved = requireDependencies(dependencies)
    const params = parseInbound('daemon/runtime/observationList', ObservationListParamsSchema, raw)
    const query: ObservationListQuery = {
      since: params.since,
      until: params.until,
      limit: params.limit ?? 100,
      ...(params.offset === undefined ? {} : { offset: params.offset }),
      ...(params.order === undefined ? {} : { order: params.order }),
      ...(params.sessionId === undefined ? {} : { sessionId: params.sessionId }),
      ...(params.taskId === undefined ? {} : { taskId: params.taskId }),
      ...(params.providerId === undefined ? {} : { providerId: params.providerId }),
      ...(params.runtimeType === undefined ? {} : { runtimeType: params.runtimeType }),
      ...(params.modelKey === undefined ? {} : { modelKey: params.modelKey }),
      ...(params.proxyMode === undefined ? {} : { proxyMode: params.proxyMode }),
    }
    return ObservationListSchema.parse(resolved.store.list(query))
  }
}
