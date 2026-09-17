/**
 * host sync 客户端 —— host 每 10s 向 Server 上报 installedBuildId 并领取目标态。
 *
 * 本任务只做「上报 + 记录目标」，不下载/校验/替换二进制；下载与安装由 T6 的升级引擎接。
 * 连接事实、installed 健康门禁与失败退避都在本模块；host 不写任何 JSON 状态（C3）。
 */

import { join } from 'node:path'
import { DAEMON_RUNTIME_STATE_FILENAME, readDaemonRuntimeState } from '../daemon-runtime-state'

/** Server 端点（§4.4）：POST /api/daemon/hostSync。 */
export const HOST_SYNC_PATH = '/api/daemon/hostSync'

/**
 * 单次 run 的时间预算与退避参数；必须明显小于 10s timer 周期。
 *
 * 最坏耗时 ≈ probeTimeoutMs + attempts * requestTimeoutMs + (attempts - 1) * 最大退避
 * ≈ 1.5s + 2*2.5s + 1s = 7.5s，不会阻塞下一个 10s tick；一次 run 失败也不影响 timer。
 */
export const HOST_SYNC_DEFAULTS = {
  probeTimeoutMs: 1_500,
  requestTimeoutMs: 2_500,
  attempts: 2,
  backoffMs: [1_000] as readonly number[],
  maxRunMs: 8_000,
} as const

export interface HostSyncConnection {
  serverUrl: string
  computerId: number
  computerToken: string
}

export type HostSyncStatus = 'ok' | 'failed'

export interface HostSyncRequestBody {
  installedBuildId: string | null
  status: HostSyncStatus
  lastError?: string | null
}

export interface HostSyncInstallPlan {
  buildId: string
  /** Server 返回的相对路径（/dl/<buildId>/<file>）。 */
  path: string
  /** 同源解析后的绝对下载地址，供 T6 使用。 */
  url: string
  sha256: string
}

export type HostSyncOutcome =
  | { kind: 'none' }
  | { kind: 'install'; plan: HostSyncInstallPlan }
  | { kind: 'error'; code: string; message: string; attempts: number; retriable: boolean }

export interface InstalledProbeResult {
  installedBuildId: string | null
  /** 不可用原因（用于日志与测试断言，不进入协议）。 */
  reason: string
  port: number | null
}

export interface HostSyncDependencies {
  fetchImpl: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function registerStateOf(body: Record<string, unknown>): string | null {
  const control = asRecord(body.computerControl)
  const register = asRecord(control?.register)
  return readString(register?.state)
}

/**
 * 取当前 installedBuildId（只认健康运行版本，§4.7 步骤 2）。
 *
 * 唯一来源是本机 GET /api/daemon/status：要求 daemon.runtime.json 可达、实例一致、
 * status=ok、buildId 存在、register 收敛。任一不满足都返回 null；绝不用二进制
 * `--version` 或 runtime state 里的 buildId 冒充已装版本。
 */
export async function probeInstalledBuildId(options: {
  dataRoot: string
  fetchImpl: typeof fetch
  timeoutMs?: number
}): Promise<InstalledProbeResult> {
  const state = readDaemonRuntimeState(join(options.dataRoot, DAEMON_RUNTIME_STATE_FILENAME))
  if (!state) {
    return { installedBuildId: null, reason: 'daemon.runtime.json missing or invalid', port: null }
  }
  let response: Response
  try {
    response = await options.fetchImpl(`http://127.0.0.1:${state.port}/api/daemon/status`, {
      signal: AbortSignal.timeout(options.timeoutMs ?? HOST_SYNC_DEFAULTS.probeTimeoutMs),
    })
  } catch (error) {
    return {
      installedBuildId: null,
      reason: `daemon status unreachable: ${messageOf(error)}`,
      port: state.port,
    }
  }
  if (!response.ok) {
    return {
      installedBuildId: null,
      reason: `daemon status HTTP ${response.status}`,
      port: state.port,
    }
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { installedBuildId: null, reason: 'daemon status is not JSON', port: state.port }
  }
  const record = asRecord(body)
  if (record?.status !== 'ok') {
    return { installedBuildId: null, reason: 'daemon status is not ok', port: state.port }
  }
  if (record.instanceId !== state.instanceId) {
    return {
      installedBuildId: null,
      reason: 'daemon status instanceId does not match runtime state',
      port: state.port,
    }
  }
  const buildId = readString(record.buildId)
  if (!buildId) {
    return { installedBuildId: null, reason: 'daemon status has no buildId', port: state.port }
  }
  const registerState = registerStateOf(record)
  if (registerState !== 'registered') {
    return {
      installedBuildId: null,
      reason: `daemon register is not converged (${registerState ?? 'unknown'})`,
      port: state.port,
    }
  }
  return { installedBuildId: buildId, reason: 'healthy', port: state.port }
}

function isRetriableStatus(status: number): boolean {
  return status >= 500 || status === 429
}

async function responseError(
  response: Response,
): Promise<{ code: string; message: string; retriable: boolean }> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    body = undefined
  }
  const record = asRecord(body)
  const code = readString(record?.code) ?? `HttpError`
  const message = readString(record?.message) ?? `hostSync failed with HTTP ${response.status}`
  return { code, message, retriable: isRetriableStatus(response.status) }
}

function parseInstallPlan(
  record: Record<string, unknown>,
  serverUrl: string,
): { ok: true; plan: HostSyncInstallPlan } | { ok: false; message: string } {
  const buildId = readString(record.buildId)
  const path = readString(record.path)
  const sha256 = readString(record.sha256)
  if (!buildId || !path || !sha256) {
    return { ok: false, message: 'hostSync install action is missing buildId/path/sha256' }
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    return { ok: false, message: 'hostSync install action has an invalid sha256' }
  }
  let origin: string
  let resolved: URL
  try {
    origin = new URL(serverUrl).origin
    resolved = new URL(path, serverUrl)
  } catch {
    return { ok: false, message: `hostSync install path is not a valid URL: ${path}` }
  }
  if (resolved.origin !== origin) {
    return {
      ok: false,
      message: `hostSync install path is not same-origin with the Server: ${path}`,
    }
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    return { ok: false, message: `hostSync install path has an unsupported protocol: ${path}` }
  }
  return { ok: true, plan: { buildId, path, url: resolved.toString(), sha256 } }
}

/** 解析 hostSync 成功响应；非法/跨域一律视为不可重试的合同错误。 */
export function parseHostSyncResponse(
  body: unknown,
  serverUrl: string,
): { ok: true; outcome: HostSyncOutcome } | { ok: false; code: string; message: string } {
  const record = asRecord(body)
  if (!record || typeof record.action !== 'string') {
    return { ok: false, code: 'InvalidEndpointResponse', message: 'hostSync response is malformed' }
  }
  if (record.action === 'none') return { ok: true, outcome: { kind: 'none' } }
  if (record.action === 'install') {
    const parsed = parseInstallPlan(record, serverUrl)
    if (!parsed.ok) return { ok: false, code: 'InvalidEndpointResponse', message: parsed.message }
    return { ok: true, outcome: { kind: 'install', plan: parsed.plan } }
  }
  return {
    ok: false,
    code: 'InvalidEndpointResponse',
    message: `hostSync response has an unknown action: ${record.action}`,
  }
}

export interface PostHostSyncOptions extends HostSyncDependencies {
  connection: HostSyncConnection
  request: HostSyncRequestBody
  attempts?: number
  requestTimeoutMs?: number
  backoffMs?: readonly number[]
  maxRunMs?: number
}

/**
 * POST /api/daemon/hostSync，失败按退避重试，但整次 run 有界（maxRunMs + attempts）。
 *
 * 网络错误、超时、5xx、429 视为可重试；4xx 合同错误不重试。每次 run 结束即退出，
 * 由 systemd timer / launchd StartInterval 10s 后再次调用。
 */
export async function postHostSync(options: PostHostSyncOptions): Promise<HostSyncOutcome> {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const attempts = options.attempts ?? HOST_SYNC_DEFAULTS.attempts
  const requestTimeoutMs = options.requestTimeoutMs ?? HOST_SYNC_DEFAULTS.requestTimeoutMs
  const backoff = options.backoffMs ?? HOST_SYNC_DEFAULTS.backoffMs
  const deadline = now() + (options.maxRunMs ?? HOST_SYNC_DEFAULTS.maxRunMs)

  let url: string
  try {
    url = new URL(HOST_SYNC_PATH, options.connection.serverUrl).toString()
  } catch (error) {
    return {
      kind: 'error',
      code: 'InvalidServerUrl',
      message: messageOf(error),
      attempts: 0,
      retriable: false,
    }
  }
  const payload: HostSyncRequestBody = {
    installedBuildId: options.request.installedBuildId,
    status: options.request.status,
  }
  if (options.request.status === 'failed' || options.request.lastError != null) {
    payload.lastError = options.request.lastError ?? null
  }
  const body = JSON.stringify(payload)

  let attempt = 0
  let last: { code: string; message: string; retriable: boolean } = {
    code: 'EndpointUnreachable',
    message: 'hostSync was never attempted',
    retriable: true,
  }
  while (attempt < attempts) {
    if (attempt > 0) {
      const wait = backoff[Math.min(attempt - 1, backoff.length - 1)] ?? 0
      if (now() + wait > deadline) break
      await sleep(wait)
    }
    attempt += 1
    try {
      const response = await options.fetchImpl(url, {
        method: 'POST',
        headers: {
          authorization: `Computer ${options.connection.computerToken}`,
          'content-type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
      if (response.ok) {
        let parsedBody: unknown
        try {
          parsedBody = await response.json()
        } catch {
          return {
            kind: 'error',
            code: 'InvalidEndpointResponse',
            message: 'hostSync response is not JSON',
            attempts: attempt,
            retriable: false,
          }
        }
        const parsed = parseHostSyncResponse(parsedBody, options.connection.serverUrl)
        if (parsed.ok) return parsed.outcome
        return {
          kind: 'error',
          code: parsed.code,
          message: parsed.message,
          attempts: attempt,
          retriable: false,
        }
      }
      last = await responseError(response)
    } catch (error) {
      last = { code: 'EndpointUnreachable', message: messageOf(error), retriable: true }
    }
    if (!last.retriable || attempt >= attempts || now() >= deadline) break
  }
  return {
    kind: 'error',
    code: last.code,
    message: last.message,
    attempts: attempt,
    retriable: last.retriable,
  }
}
