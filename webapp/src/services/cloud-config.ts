import { useSyncExternalStore } from 'react'
import { v4 as uuidv4 } from 'uuid'
import { buildId } from '@/lib/build-id'
import { postPublicJson } from '@/lib/sdk/http-transport'
import { isCapacitor, isTauri } from '@/utils/platform'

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
  /** 最新发布的服务端 buildId；只用于判断服务器是否落后，不用于客户端/守护进程升级。 */
  latestBuildId?: string | null
}

type Phase = 'loading' | 'ready' | 'error'

interface CloudConfigState {
  manifest: CloudManifest | null
  phase: Phase
}

const CACHE_KEY = 'beecodeai.manifest.v1'
const CLIENT_ID_KEY = 'beecodeai.client-id'
const CLOUD_API_BASE = import.meta.env.VITE_CLOUD_API_BASE ?? 'https://code.ezboti.com/api'
const TIMEOUT_MS = 10_000

let state: CloudConfigState = { manifest: readCachedManifest(), phase: 'loading' }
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

function clientType(): string {
  if (isTauri()) return 'desktop'
  if (isCapacitor()) return 'android'
  return 'web'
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

async function requestManifest(): Promise<CloudManifest | null> {
  const payload = await postPublicJson<{ manifest?: unknown }>(
    `${CLOUD_API_BASE.replace(/\/+$/, '')}/client/start`,
    {
      clientId: getClientId(),
      clientType: clientType(),
      buildId: buildId ?? 'dev',
      serverId: null,
      startupState: 'cold',
    },
    TIMEOUT_MS,
  )
  if (payload === null || typeof payload !== 'object') throw new Error('invalid manifest response')
  const manifest = payload.manifest
  if (manifest === null) return null
  if (!isManifest(manifest)) throw new Error('invalid manifest')
  return manifest
}

/** 启动时只请求一次；失败/取消不重试。 */
export function startCloudConfig() {
  if (started) return
  started = true
  void refreshCloudConfig()
}

/** 公告页手动重试用；和启动请求共用同一个 in-flight。 */
export async function refreshCloudConfig(): Promise<void> {
  if (inFlight) return inFlight
  inFlight = (async () => {
    setState({ manifest: state.manifest, phase: 'loading' })
    try {
      const manifest = await requestManifest()
      if (manifest === null) {
        setState({ manifest: state.manifest, phase: 'ready' })
        return
      }
      writeCachedManifest(manifest)
      setState({ manifest, phase: 'ready' })
    } catch {
      setState({ manifest: state.manifest, phase: 'error' })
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
