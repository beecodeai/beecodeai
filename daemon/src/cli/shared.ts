/**
 * CLI 共享工具 — 固定 Server/Daemon transport 和 daemon service 配置
 */

import { execSync } from 'node:child_process'

import { DEPLOY_ENV, DEV_PORT, getEnvSuffixFor } from '../env-config'
import { encodeSessionContext, getSessionContext } from '../session-context'

const SERVICE_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`
const DEFAULT_PORT = DEV_PORT

/**
 * 从 ExecStart 字符串解析 --port 参数
 *
 * 接受 `systemctl show -p ExecStart --value <service>` 的输出，形如：
 *   { path=/usr/bin/node ; argv[]=/usr/bin/node --import tsx /cli.ts daemon run --port 9687 ; ... }
 *
 * 支持 `--port 9687`（空格）和 `--port=9687`（等号）两种格式。
 */
export function parsePortFromExecStart(execStart: string): number | null {
  if (!execStart) return null
  const match = execStart.match(/--port[=\s]+(\d+)/)
  return match ? parseInt(match[1], 10) : null
}

/**
 * Resolve the configured port of this deployment's systemd service.
 *
 * Unlike resolveDaemonPort, this intentionally ignores BEECODEAI_PORT because
 * service inspection must describe the service itself, not the calling CLI's
 * client routing override. Returns null when the service is unavailable or its
 * ExecStart does not declare a port.
 */
export function resolveServicePort(platform: NodeJS.Platform = process.platform): number | null {
  if (platform !== 'linux') return null
  try {
    const execStart = execSync(`systemctl show -p ExecStart --value ${SERVICE_NAME}`, {
      encoding: 'utf-8',
    }).trim()
    return parsePortFromExecStart(execStart)
  } catch {
    return null
  }
}

/**
 * 解析 daemon 端口 — 三级 fallback
 *
 * 优先级：
 * 1. BEECODEAI_PORT 环境变量（用户显式覆盖，跨机器/多实例场景）
 * 2. systemd ExecStart 解析（生产环境自动发现）
 * 3. 默认 9628（开发场景 fallback）
 */
export function resolveDaemonPort(): number {
  if (process.env.BEECODEAI_PORT) {
    return parseInt(process.env.BEECODEAI_PORT, 10)
  }
  return resolveServicePort() ?? DEFAULT_PORT
}

function requireEndpoint(field: 'serverUrl' | 'daemonUrl'): string {
  const value = getSessionContext()?.[field]
  if (!value) throw new Error(`缺少 session context ${field}，无法路由请求`)
  return value
}

/** Resolve the only allowed Server API base URL for this CLI invocation. */
export function resolveServerBaseUrl(): string {
  return requireEndpoint('serverUrl')
}

/** Resolve the only allowed Daemon API base URL for this CLI invocation. */
export function resolveDaemonBaseUrl(): string {
  return requireEndpoint('daemonUrl')
}

/** Read the current session agent identity, when available. */
export function getAgentId(): number | null {
  return getSessionContext()?.agentId ?? null
}

/**
 * 必须获取 agent id，取不到抛异常
 *
 * 适用场景：task create/close/update...、comment create 等写命令。
 * 异常由 withErrorHandling 捕获 → 打印错误信息 → exit(1)。
 */
export function requireAgentId(): number {
  const id = getAgentId()
  if (!id) {
    throw new Error('无法确定 Agent 身份：缺少 session context')
  }
  return id
}

/** Read the current author task context, when available. */
export function getAuthorTaskId(): number | null {
  return getSessionContext()?.taskId ?? null
}

/**
 * 必须获取 task id，取不到抛异常
 *
 * 适用场景：task create/close/update...、comment create 等写命令。
 * 异常由 withErrorHandling 捕获 → 打印错误信息 → exit(1)。
 */
export function parsePositiveId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('ID 必须是正整数')
  return id
}

export function parseTaskId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error('Task ID 必须是正整数')
  }
  return id
}

export function requireTaskId(): number {
  const id = getAuthorTaskId()
  if (!id) {
    throw new Error('无法确定 Task 上下文：缺少 session context')
  }
  return id
}

/** 必须获取当前 Session identity。 */
export function requireSessionId(): number {
  const id = getSessionContext()?.sessionId
  if (!id) {
    throw new Error('无法确定 Session 上下文：缺少 session context')
  }
  return id
}

class EndpointApiError extends Error {
  readonly code: string
  readonly status: number
  readonly data?: unknown

  constructor(options: { code: string; message: string; status: number; data?: unknown }) {
    super(options.message)
    this.name = 'EndpointApiError'
    this.code = options.code
    this.status = options.status
    this.data = options.data
  }
}

async function endpointApiCall(
  baseUrl: string,
  method: string,
  params: Record<string, unknown>,
  sessionContext?: string,
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(`${baseUrl}/api/${method}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(sessionContext ? { 'x-beecodeai-session-context': sessionContext } : {}),
      },
      body: JSON.stringify(params),
      signal,
    })
  } catch {
    if (
      signal?.aborted &&
      signal.reason instanceof DOMException &&
      signal.reason.name === 'TimeoutError'
    ) {
      throw new EndpointApiError({
        code: 'OutcomeUnknown',
        message: `Daemon request timed out after 5000ms: ${method}`,
        status: 504,
      })
    }
    throw new EndpointApiError({
      code: 'EndpointUnreachable',
      message: `Endpoint request failed: ${method}`,
      status: 503,
    })
  }

  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const error =
      payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined
    throw new EndpointApiError({
      code: typeof error?.code === 'string' ? error.code : 'HttpError',
      message:
        typeof error?.message === 'string' ? error.message : `API call failed: ${response.status}`,
      status: response.status,
      data: error?.data,
    })
  }

  return response.json()
}

/** Call a Server-owned RPC. This transport never resolves or retries the Daemon endpoint. */
export function serverApiCall(
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const context = getSessionContext()
  if (!context) throw new Error('缺少 session context，无法调用 Server')
  return endpointApiCall(resolveServerBaseUrl(), method, params, encodeSessionContext(context))
}

/** Call a Daemon-owned RPC. This transport never resolves or retries the Server endpoint. */
export function daemonApiCall(
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  return endpointApiCall(
    resolveDaemonBaseUrl(),
    method,
    params,
    undefined,
    AbortSignal.timeout(5000),
  )
}

/**
 * 输出结果：--json 模式输出原始 JSON，否则输出格式化内容
 *
 * @param result API 返回结果
 * @param humanize 格式化函数，接收结果并打印人类友好的输出
 */
export function output(result: unknown, humanize: (data: unknown) => void): void {
  const opts = getGlobalOpts()
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    humanize(result)
  }
}

/**
 * 获取全局选项（延迟初始化，避免循环依赖）
 */
let _globalOpts: Record<string, unknown> | null = null

export function setGlobalOpts(opts: Record<string, unknown>): void {
  _globalOpts = opts
}

function getGlobalOpts(): Record<string, unknown> {
  return _globalOpts ?? {}
}

/**
 * 处理 CLI action 的通用错误处理包装
 */
export function withErrorHandling<T extends (...args: never[]) => Promise<void>>(
  action: T,
): (...args: Parameters<T>) => Promise<void> {
  return async (...args: Parameters<T>) => {
    try {
      await action(...args)
    } catch (err) {
      if (getGlobalOpts().json) {
        const detail = err as {
          message?: string
          code?: string
          status?: number
          maxBytes?: number
          data?: unknown
        }
        console.error(
          JSON.stringify({
            code: detail.code ?? 'InternalError',
            message: detail.message ?? String(err),
            status: detail.status,
            maxBytes: detail.maxBytes,
            data: detail.data,
          }),
        )
      } else {
        console.error('错误:', err instanceof Error ? err.message : err)
      }
      process.exit(1)
    }
  }
}

/**
 * 执行系统命令（带 sudo），stdio 继承以支持交互式密码输入
 */
export function execSudo(cmd: string): void {
  const { execSync } = require('node:child_process') as typeof import('node:child_process')
  execSync(cmd, { stdio: 'inherit' })
}
