import { useSyncExternalStore } from 'react'
import { v4 as uuidv4 } from 'uuid'
import { APP_ENV, siteOrigin } from '@/constants/env'
import { buildId } from '@/lib/build-id'
import { postPublicJson } from '@/lib/sdk/http-transport'
import { isCapacitor, isTauri } from '@/utils/platform'
import { hasLocalRuntime } from './local-runtime'
import {
  type ClientStartupState,
  readServerId,
  readStartupState,
  rememberServerId,
} from './server-identity'
import { getServerUrl } from './server-url'

export interface CloudContact {
  imageUrl?: string
  fallbackText?: string
}

export interface CloudAnnouncement {
  id: string
  title: string
  body: string
  endsAt?: string | null
}

export interface CloudManifest {
  contact?: CloudContact | null
  announcement?: CloudAnnouncement | null
  /** 最新发布的服务端 buildId；只用于判断服务器是否落后，不用于客户端/接入器升级。 */
  latestBuildId?: string | null
}

type CloudConfigStatus = 'loading' | 'ready' | 'failed'

interface CloudConfigState {
  manifest: CloudManifest | null
  status: CloudConfigStatus
}

const CACHE_KEY = 'beecodeai.manifest.v1.' + APP_ENV
const CLIENT_ID_KEY = 'beecodeai.client-id'
const SITE_ORIGIN = siteOrigin(APP_ENV)
const CLOUD_API_BASE =
  import.meta.env.VITE_CLOUD_API_BASE ?? (SITE_ORIGIN ? SITE_ORIGIN + '/api' : '')
const TIMEOUT_MS = 10_000

let state: CloudConfigState = { manifest: readCachedManifest(), status: 'loading' }
let started = false
let inFlight: Promise<void> | null = null
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

function setState(next: CloudConfigState) {
  state = next
  emit()
}

function isManifest(value: unknown): value is CloudManifest {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function readCachedManifest(): CloudManifest | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (!isManifest(value)) {
      window.localStorage.removeItem(CACHE_KEY)
      return null
    }
    return value
  } catch {
    try {
      window.localStorage.removeItem(CACHE_KEY)
    } catch {
      // 存储不可用时只影响缓存，不影响页面。
    }
    return null
  }
}

function writeCachedManifest(manifest: CloudManifest) {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(manifest))
  } catch {
    // 隐私模式/配额满：本次仍使用内存里的 manifest。
  }
}

function clearCachedManifest() {
  try {
    window.localStorage.removeItem(CACHE_KEY)
  } catch {
    // 存储不可用时只影响缓存，不影响页面。
  }
}

function clientType(): string {
  if (isTauri()) return 'desktop'
  if (!isCapacitor()) return 'web'
  // 主机版（APK 内置 server）才有本机运行时插件；标准版是纯客户端。
  return hasLocalRuntime() ? 'androidHost' : 'android'
}

function getClientId(): string {
  try {
    const existing = window.localStorage.getItem(CLIENT_ID_KEY)
    if (existing) return existing
    const id = makeClientId()
    window.localStorage.setItem(CLIENT_ID_KEY, id)
    return id
  } catch {
    return makeClientId()
  }
}

function makeClientId(): string {
  return uuidv4().replace(/-/g, '')
}

export interface ClientStartPayload extends Record<string, unknown> {
  clientId: string
  clientType: string
  buildId: string
  serverId: string | null
  startupState: ClientStartupState
}

/** client/start 只需要 health 的服务器标识；其它字段由 useAppState 消费。 */
export interface ClientStartServerHealth {
  serverId?: string | null
}

/** 缓存为空时最多等 App 启动 health 的时间：health 正常 <100ms，超时按 null 继续。 */
const SERVER_HEALTH_WAIT_MS = 2_000

/**
 * 解析 client/start 的 serverId。
 *
 * - 缓存命中直接用，不等 health；
 * - 缓存为空且有服务器地址时，复用 App 启动已有的 health，最多等 2 秒；
 * - 没有服务器地址（native 首次启动）或 health 失败/超时按 null。
 */
async function resolveServerId(
  serverUrl: string | null,
  serverHealth: Promise<ClientStartServerHealth | null> | undefined,
): Promise<string | null> {
  const cached = readServerId(serverUrl)
  if (cached || !serverUrl || !serverHealth) return cached
  const health = await new Promise<ClientStartServerHealth | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), SERVER_HEALTH_WAIT_MS)
    serverHealth.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
  const serverId = health?.serverId?.trim() || null
  if (serverId) rememberServerId(serverUrl, serverId)
  return serverId
}

/** client/start 的请求体：当前服务器标识按地址缓存，启动状态按本地登录凭证判断。 */
export async function buildClientStartPayload(
  serverHealth?: Promise<ClientStartServerHealth | null>,
): Promise<ClientStartPayload> {
  const serverUrl = getServerUrl()
  return {
    clientId: getClientId(),
    clientType: clientType(),
    buildId: buildId ?? 'dev',
    serverId: await resolveServerId(serverUrl, serverHealth),
    startupState: await readStartupState(serverUrl),
  }
}

async function requestManifest(
  serverHealth?: Promise<ClientStartServerHealth | null>,
): Promise<CloudManifest | null> {
  const payload = await postPublicJson<{ manifest?: unknown }>(
    `${CLOUD_API_BASE.replace(/\/+$/, '')}/client/start`,
    await buildClientStartPayload(serverHealth),
    TIMEOUT_MS,
  )
  if (payload === null || typeof payload !== 'object') throw new Error('invalid manifest response')
  const manifest = payload.manifest
  if (manifest === null) return null
  if (!isManifest(manifest)) throw new Error('invalid manifest')
  return manifest
}

export interface StartCloudConfigOptions {
  /** App 启动时已有的 server/health；client/start 复用它，不新增请求。 */
  serverHealth?: Promise<ClientStartServerHealth | null>
}

/** 启动时只请求一次；失败/取消不重试。 */
export function startCloudConfig(options?: StartCloudConfigOptions) {
  if (started) return
  started = true
  if (!CLOUD_API_BASE) {
    clearCachedManifest()
    setState({ manifest: null, status: 'ready' })
    return
  }
  void refreshCloudConfig(options?.serverHealth)
}

/**
 * 启动时请求一次；并发调用共用同一个 in-flight。
 * 加载中不使用缓存；加载结束（成功/失败/null）后再用结果或缓存。
 */
export async function refreshCloudConfig(
  serverHealth?: Promise<ClientStartServerHealth | null>,
): Promise<void> {
  if (!CLOUD_API_BASE) {
    clearCachedManifest()
    setState({ manifest: null, status: 'ready' })
    return
  }
  if (inFlight) return inFlight
  inFlight = (async () => {
    setState({ manifest: state.manifest, status: 'loading' })
    try {
      const manifest = await requestManifest(serverHealth)
      if (manifest === null) {
        // null 是云端明确的「没有 live manifest」：清缓存，按正常空态展示。
        clearCachedManifest()
        setState({ manifest: null, status: 'ready' })
        return
      }
      writeCachedManifest(manifest)
      setState({ manifest, status: 'ready' })
    } catch (cause) {
      console.warn('[cloud] manifest request failed', cause)
      setState({ manifest: state.manifest, status: 'failed' })
    } finally {
      inFlight = null
    }
  })()
  return inFlight
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useCloudConfig(): CloudConfigState {
  return useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  )
}
