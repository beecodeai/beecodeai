import { useCallback, useEffect, useRef, useState } from 'react'
import { SdkError } from '@/lib/sdk/errors'
import type { HumanSessionResult, HumanUser } from '@/lib/sdk/modules/auth'
import {
  disconnect,
  ensureConnected,
  getClient,
  initClient,
  onUnauthorized,
} from '@/services/agent-client'
import { clearAppData, refreshAppData } from '@/services/app-data'
import { humanSessionStore } from '@/services/human-session'
import { clearServerUrl, getServerUrl } from '@/services/server-url'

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
  switchServer(): void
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
  const refreshInFlightRef = useRef<{
    generation: number
    promise: Promise<ServerHealth | null>
  } | null>(null)
  const generationRef = useRef(0)
  const exitInFlightRef = useRef<Promise<void> | null>(null)
  const tokenRef = useRef<string | null>(null)

  const probeServerInfo = useCallback(
    (expectedGeneration: number): Promise<ServerHealth | null> => {
      if (refreshInFlightRef.current?.generation === expectedGeneration) {
        return refreshInFlightRef.current.promise
      }
      const operation = (async () => {
        const url = getServerUrl()
        if (!url) {
          if (generationRef.current === expectedGeneration) {
            setServerBuild({ state: 'unavailable' })
          }
          return null
        }
        if (!getClient()) initClient(url)
        const client = getClient()
        if (!client) throw new Error('Server client 初始化失败')
        if (generationRef.current === expectedGeneration) setServerBuild({ state: 'loading' })
        try {
          const health = await client.server.health()
          if (generationRef.current === expectedGeneration) {
            setServerBuild(
              health.buildId ? { state: 'ready', buildId: health.buildId } : { state: 'ready' },
            )
          }
          return health
        } catch (cause) {
          if (generationRef.current === expectedGeneration) {
            setServerBuild({ state: 'unavailable' })
          }
          throw cause
        }
      })()
      refreshInFlightRef.current = { generation: expectedGeneration, promise: operation }
      const clear = () => {
        if (refreshInFlightRef.current?.promise === operation) refreshInFlightRef.current = null
      }
      void operation.then(clear, clear)
      return operation
    },
    [],
  )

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
      const health = await probeServerInfo(generation)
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
        tokenRef.current = null
        setStatus('login')
        return
      }
      tokenRef.current = token
      try {
        const me = await client.auth.me()
        if (generationRef.current !== generation) return
        setUser(me.user)
        await enterProduct(generation)
      } catch (cause) {
        if (cause instanceof SdkError && cause.status === 401) {
          // The authenticated transport has already entered the central
          // invalidation path. Avoid a second token/store cleanup here.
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

  const expireSession = useCallback((code: string): Promise<void> => {
    if (exitInFlightRef.current) return exitInFlightRef.current
    const operation = (async () => {
      const url = getServerUrl()
      ++generationRef.current
      tokenRef.current = null
      clearAppData()
      setUser(null)
      setError(null)
      setAuthMessage(invalidSessionMessage(code))
      setStatus('login')
      await disconnect().catch(() => undefined)
      if (url) await humanSessionStore.remove(url).catch(() => undefined)
    })()
    exitInFlightRef.current = operation
    const clear = () => {
      if (exitInFlightRef.current === operation) exitInFlightRef.current = null
    }
    void operation.then(clear, clear)
    return operation
  }, [])

  useEffect(
    () =>
      onUnauthorized(({ error: sdkError, client, credential }) => {
        if (client !== getClient() || credential !== tokenRef.current) return
        void expireSession(sdkError.code)
      }),
    [expireSession],
  )

  const establishSession = useCallback(
    async (result: HumanSessionResult) => {
      const url = getServerUrl()
      if (!url) throw new Error('Server 地址不存在')
      if (exitInFlightRef.current) await exitInFlightRef.current.catch(() => undefined)
      if (!getClient()) initClient(url)
      await humanSessionStore.set(url, result.token)
      tokenRef.current = result.token
      setUser(result.user)
      setAuthMessage(null)
      const generation = ++generationRef.current
      setStatus('loading')
      try {
        await enterProduct(generation)
      } catch (cause) {
        if (generationRef.current === generation) {
          setError(cause instanceof Error ? cause.message : '初始化失败')
          setStatus('error')
        }
        throw cause
      }
    },
    [enterProduct],
  )

  const logout = useCallback(async () => {
    if (exitInFlightRef.current) return exitInFlightRef.current
    const url = getServerUrl()
    const client = getClient()
    const token = tokenRef.current
    const operation = (async () => {
      tokenRef.current = null
      ++generationRef.current
      clearAppData()
      setUser(null)
      setError(null)
      setAuthMessage(null)
      setStatus('login')
      await Promise.allSettled([
        disconnect(),
        url ? humanSessionStore.remove(url) : Promise.resolve(),
        client && token ? client.auth.logout(token) : Promise.resolve(),
      ])
    })()
    exitInFlightRef.current = operation
    const clear = () => {
      if (exitInFlightRef.current === operation) exitInFlightRef.current = null
    }
    void operation.then(clear, clear)
    return operation
  }, [])

  const switchServer = useCallback(() => {
    tokenRef.current = null
    ++generationRef.current
    clearAppData()
    clearServerUrl()
    setUser(null)
    setError(null)
    setAuthMessage(null)
    setServerBuild({ state: 'unavailable' })
    setStatus('setup')
    void disconnect().catch(() => undefined)
  }, [])

  const refreshServerInfo = useCallback(async () => {
    try {
      await probeServerInfo(generationRef.current)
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
    switchServer,
    refreshServerInfo,
  }
}
