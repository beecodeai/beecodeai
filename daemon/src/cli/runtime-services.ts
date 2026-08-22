import type { CliRuntime } from './runtime'

export interface AttachmentFetchResponse {
  readonly ok: boolean
  readonly status: number
  readonly headers: Pick<Headers, 'get'>
  readonly body: { cancel(reason?: unknown): Promise<void> } | null
  json(): Promise<unknown>
}

export function parsePositiveId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('ID 必须是正整数')
  return id
}

export function parseTaskId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Task ID 必须是正整数')
  return id
}

export interface CliCommandServices {
  readonly runtime: CliRuntime
  readonly output: (result: unknown, humanize: (data: unknown) => void) => void
  readonly serverApiCall: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  readonly daemonApiCall: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  readonly serverFetch: (path: string, init?: RequestInit) => Promise<Response>
  readonly withServerAttachmentFetch: <T>(
    path: string,
    init: RequestInit | undefined,
    consume: (response: AttachmentFetchResponse) => Promise<T>,
  ) => Promise<T>
  readonly requireAgentId: () => number
  readonly requireTaskId: () => number
  readonly requireSessionId: () => number
  readonly getAgentId: () => number | null
  readonly getAuthorTaskId: () => number | null
  readonly resolveServerBaseUrl: () => string
  readonly resolveDaemonBaseUrl: () => string
  readonly write: (value: string) => void
  readonly withErrorHandling: <T extends (...args: never[]) => Promise<void>>(
    action: T,
  ) => (...args: Parameters<T>) => Promise<void>
}

export function createCliCommandServices(runtime: CliRuntime): CliCommandServices {
  return {
    runtime,
    output: (result, humanize) => {
      if (runtime.json) runtime.write(JSON.stringify(result, null, 2))
      else humanize(result)
    },
    serverApiCall: runtime.serverApiCall.bind(runtime),
    daemonApiCall: runtime.daemonApiCall.bind(runtime),
    serverFetch: runtime.serverFetch.bind(runtime),
    withServerAttachmentFetch: runtime.withServerAttachmentFetch.bind(runtime),
    requireAgentId: runtime.requireAgentId.bind(runtime),
    requireTaskId: runtime.requireTaskId.bind(runtime),
    requireSessionId: runtime.requireSessionId.bind(runtime),
    getAgentId: runtime.getAgentId.bind(runtime),
    getAuthorTaskId: runtime.getAuthorTaskId.bind(runtime),
    resolveServerBaseUrl: runtime.resolveServerBaseUrl.bind(runtime),
    resolveDaemonBaseUrl: runtime.resolveDaemonBaseUrl.bind(runtime),
    write: runtime.write.bind(runtime),
    withErrorHandling:
      (action) =>
      async (...args) => {
        try {
          await action(...args)
        } catch (error) {
          runtime.writeError(error)
        }
      },
  }
}
