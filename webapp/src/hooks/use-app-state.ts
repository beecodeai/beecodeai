import { useCallback, useEffect, useState } from 'react'
import { ensureConnected, getClient, initClient } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import { getServerUrl } from '@/services/server-url'

export type AppStatus = 'init' | 'loading' | 'setup' | 'ready' | 'error'
export interface AppState {
  status: AppStatus
  error: string | null
  retry(): void
  handleSetupComplete(): void
}

export function useAppState(): AppState {
  const [status, setStatus] = useState<AppStatus>('init')
  const [error, setError] = useState<string | null>(null)
  const init = useCallback(async () => {
    const url = getServerUrl()
    if (!url) {
      setStatus('setup')
      return
    }
    setStatus('loading')
    setError(null)
    try {
      if (!getClient()) initClient(url)
      const client = getClient()
      if (!client) throw new Error('Server client 初始化失败')
      await client.server.health()
      const [, dataResult] = await Promise.allSettled([
        ensureConnected(),
        useComputerStore.getState().fetchComputers(),
      ])
      // Realtime improves freshness but HTTP snapshots remain the durable product baseline.
      if (dataResult.status === 'rejected') throw dataResult.reason
      setStatus('ready')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '初始化失败')
      setStatus('error')
    }
  }, [])
  useEffect(() => {
    void init()
  }, [init])
  return {
    status,
    error,
    retry: () => void init(),
    handleSetupComplete: () => void init(),
  }
}
