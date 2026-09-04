import { useCallback, useEffect, useRef, useState } from 'react'
import { SdkError } from '@/lib/sdk/errors'
import type { HumanSessionResult, HumanUser } from '@/lib/sdk/modules/auth'
import { disconnect, ensureConnected, getClient, initClient } from '@/services/agent-client'
import { refreshAppData } from '@/services/app-data'
import { humanSessionStore } from '@/services/human-session'
import { getServerUrl } from '@/services/server-url'

export type AppStatus = 'init' | 'loading' | 'setup' | 'bootstrap' | 'login' | 'ready' | 'error'
export type ServerBuildState =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'ready'; buildId?: string }

interface ServerHealth {
  initialized: boolean
  buildId?: string
}

export interface AppState {
  status: AppStatus
  error: string | null
  authMessage: string | null
  user: HumanUser | null
  serverBuild: ServerBuildState
  retry(): void
  handleSetupComplete(): void
  establishSession(result: HumanSessionResult): Promise<void>
  logout(): Promise<void>
  refreshServerInfo(): Promise<void>
}

function invalidSessionMessage(code: string): string {
  return code === 'AccountDisabled' ? '账号已停用，请联系其他用户恢复' : '登录已失效，请重新登录'
}

export function useAppState(): AppState {
  const [status, setStatus] = useState<AppStatus>('init')
  const [error, setError] = useState<string | null>(null)
  const [authMessage, setAuthMessage] = useState<string | null>(null)
  const [user, setUser] = useState<HumanUser | null>(null)
  const [serverBuild, setServerBuild] = useState<ServerBuildState>({ state: 'loading' })
  const refreshInFlightRef = useRef<Promise<ServerHealth | null> | null>(null)
  const generationRef = useRef(0)

  const probeServerInfo = useCallback((): Promise<ServerHealth | null> => {
    if (refreshInFlightRef.current) return refreshInFlightRef.current
    const operation = (async () => {
      const url = getServerUrl()
      if (!url) {
        setServerBuild({ state: 'unavailable' })
        return null
      }
      if (!getClient()) initClient(url)
      const client = getClient()
      if (!client) throw new Error('Server client 初始化失败')
      setServerBuild({ state: 'loading' })
      try {
        const health = await client.server.health()
        setServerBuild(
          health.buildId ? { state: 'ready', buildId: health.buildId } : { state: 'ready' },
        )
        return health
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

  const enterProduct = useCallback(async (expectedGeneration: number) => {
    await Promise.all([ensureConnected().catch(() => undefined), refreshAppData()])
    if (generationRef.current === expectedGeneration) setStatus('ready')
  }, [])

  const init = useCallback(async () => {
    const generation = ++generationRef.current
    const url = getServerUrl()
    if (!url) {
      setStatus('setup')
      setServerBuild({ state: 'unavailable' })
      return
    }
    setStatus('loading')
    setError(null)
    setAuthMessage(null)
    setUser(null)
    try {
      const health = await probeServerInfo()
      if (generationRef.current !== generation || !health) return
      const client = getClient()
      if (!client) throw new Error('Server client 初始化失败')
      if (!health.initialized) {
        setStatus('bootstrap')
        return
      }
      const token = await humanSessionStore.get(url)
      if (generationRef.current !== generation) return
      if (!token) {
        setStatus('login')
        return
      }
      try {
        const me = await client.auth.me()
        if (generationRef.current !== generation) return
        setUser(me.user)
        await enterProduct(generation)
      } catch (cause) {
        if (cause instanceof SdkError && cause.status === 401) {
          await humanSessionStore.remove(url)
          if (generationRef.current !== generation) return
          setAuthMessage(invalidSessionMessage(cause.code))
          setStatus('login')
          return
        }
        throw cause
      }
    } catch (cause) {
      if (generationRef.current !== generation) return
      setError(cause instanceof Error ? cause.message : '初始化失败')
      setStatus('error')
    }
  }, [enterProduct, probeServerInfo])

  useEffect(() => {
    void init()
    return () => {
      generationRef.current++
    }
  }, [init])

  const establishSession = useCallback(
    async (result: HumanSessionResult) => {
      const url = getServerUrl()
      if (!url) throw new Error('Server 地址不存在')
      await humanSessionStore.set(url, result.token)
      setUser(result.user)
      setAuthMessage(null)
      const generation = ++generationRef.current
      setStatus('loading')
      await enterProduct(generation)
    },
    [enterProduct],
  )

  const logout = useCallback(async () => {
    const url = getServerUrl()
    const client = getClient()
    const token = url ? await humanSessionStore.get(url) : null
    ++generationRef.current
    await disconnect().catch(() => undefined)
    if (url) await humanSessionStore.remove(url)
    setUser(null)
    setAuthMessage(null)
    setStatus('login')
    if (client && token) void client.auth.logout(token).catch(() => undefined)
  }, [])

  const refreshServerInfo = useCallback(async () => {
    try {
      await probeServerInfo()
    } catch {
      // Version diagnostics must not downgrade an already-ready product.
    }
  }, [probeServerInfo])

  return {
    status,
    error,
    authMessage,
    user,
    serverBuild,
    retry: () => void init(),
    handleSetupComplete: () => void init(),
    establishSession,
    logout,
    refreshServerInfo,
  }
}
