import { MANAGED_RUNTIME_TYPES } from '../runtime/managed-runtime-manifest'
import { encodeOutput } from './formatter'
import { type CliRuntime, cliError, invalidParams, operationFailed } from './runtime'

export { cliError, invalidParams, operationFailed }

export interface AttachmentFetchResponse {
  readonly ok: boolean
  readonly status: number
  readonly headers: Pick<Headers, 'get'>
  readonly body: { cancel(reason?: unknown): Promise<void> } | null
  json(): Promise<unknown>
}

export function parsePositiveId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw invalidParams('ID 必须是正整数')
  return id
}

export function parseTaskId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw invalidParams('Task ID 必须是正整数')
  return id
}

export function parseDeploymentPort(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw invalidParams(`invalid --port "${raw}"`)
  }
  return parsed
}

/** Runtime 类型候选的单一真源：daemon runtime manifest。帮助与本地校验共用。 */
export const RUNTIME_TYPE_NAMES = MANAGED_RUNTIME_TYPES

export function runtimeTypeOptionHelp(): string {
  return `Runtime 类型（${RUNTIME_TYPE_NAMES.join(' | ')}）`
}

export function parseRuntimeType(value: string): string {
  if (!(RUNTIME_TYPE_NAMES as readonly string[]).includes(value))
    throw invalidParams(`Runtime 类型无效：${value}，可选值：${RUNTIME_TYPE_NAMES.join(' | ')}`)
  return value
}

export interface CliCommandServices {
  readonly runtime: CliRuntime
  /**
   * 默认（非 --json）把 project 返回的纯数据用 TOON 编码；--json 输出 pretty JSON 全量 result。
   * project 只做字段裁剪，不新增字段；需要附加派生字段（hint 等）时先算好 view 再 output(view)，
   * 否则该字段只出现在 TOON、--json 缺失。
   * project 返回 undefined 时不追加输出（用于仍直接 write 文本的运维命令）。
   */
  readonly output: (result: unknown, project?: (data: unknown) => unknown) => void
  readonly serverApiCall: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  readonly daemonApiCall: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  readonly serverFetch: (path: string, init?: RequestInit) => Promise<Response>
  readonly withServerBinaryFetch: <T>(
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
    output: (result, project = (value) => value) => {
      if (runtime.json) {
        runtime.write(JSON.stringify(result, null, 2))
        return
      }
      const projected = project(result)
      if (projected !== undefined) runtime.write(encodeOutput(projected))
    },
    serverApiCall: runtime.serverApiCall.bind(runtime),
    daemonApiCall: runtime.daemonApiCall.bind(runtime),
    serverFetch: runtime.serverFetch.bind(runtime),
    withServerBinaryFetch: runtime.withServerBinaryFetch.bind(runtime),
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
