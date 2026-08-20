import { useCallback, useEffect, useRef, useState } from 'react'
import { ensureConnected, getClient, initClient } from '@/services/agent-client'
import { refreshAppData } from '@/services/app-data'
import { getServerUrl } from '@/services/server-url'

export type AppStatus = 'init' | 'loading' | 'setup' | 'ready' | 'error'
export type ServerBuildState =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'ready'; buildId?: string }

export interface AppState {
  status: AppStatus
  error: string | null
  serverBuild: ServerBuildState
  retry(): void
  handleSetupComplete(): void
  refreshServerInfo(): Promise<void>
}

export function useAppState(): AppState {
  const [status, setStatus] = useState<AppStatus>('init')
  const [error, setError] = useState<string | null>(null)
  const [serverBuild, setServerBuild] = useState<ServerBuildState>({ state: 'loading' })
  const refreshInFlightRef = useRef<Promise<void> | null>(null)

  const probeServerInfo = useCallback((): Promise<void> => {
    if (refreshInFlightRef.current) return refreshInFlightRef.current
    const operation = (async () => {
      const url = getServerUrl()
      if (!url) {
        setServerBuild({ state: 'unavailable' })
        return
      }
      if (!getClient()) initClient(url)
      const client = getClient()
      if (!client) {
        setServerBuild({ state: 'unavailable' })
        throw new Error('Server client 初始化失败')
      }
      setServerBuild({ state: 'loading' })
      try {
        const health = await client.server.health()
        setServerBuild(
          health.buildId ? { state: 'ready', buildId: health.buildId } : { state: 'ready' },
        )
      } catch (cause) {
        setServerBuild({ state: 'unavailable' })
        throw cause
      }
    })()
    refreshInFlightRef.current = operation
    const clear = () => {
      if (refreshInFlightRef.current === operation) refreshInFlightRef.current = null
    }
    void operation.then(clear, clear)
    return operation
  }, [])

  const refreshServerInfo = useCallback(async () => {
    try {
      await probeServerInfo()
    } catch {
      // Version diagnostics must not downgrade an already-ready product.
    }
  }, [probeServerInfo])

  const init = useCallback(async () => {
    const url = getServerUrl()
    if (!url) {
      setStatus('setup')
      setServerBuild({ state: 'unavailable' })
      return
    }
    setStatus('loading')
    setError(null)
    try {
      await probeServerInfo()
      const [, dataResult] = await Promise.allSettled([ensureConnected(), refreshAppData()])
      // Realtime improves freshness but HTTP snapshots remain the durable product baseline.
      if (dataResult.status === 'rejected') throw dataResult.reason
      setStatus('ready')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '初始化失败')
      setStatus('error')
    }
  }, [probeServerInfo])
  useEffect(() => {
    void init()
  }, [init])
  return {
    status,
    error,
    serverBuild,
    retry: () => void init(),
    handleSetupComplete: () => void init(),
    refreshServerInfo,
  }
}
