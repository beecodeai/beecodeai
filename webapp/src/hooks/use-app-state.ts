import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { isHumanSessionInvalidationCode, SdkError } from '@/lib/sdk/errors'
import type { HumanSessionResult, HumanUser } from '@/lib/sdk/modules/auth'
import {
  disconnectRealtime,
  ensureConnected,
  getClient,
  initClient,
  onHumanSessionInvalid,
} from '@/services/agent-client'
import { clearAppData, refreshAppData } from '@/services/app-data'
import { useBackupStatusStore } from '@/services/backup-status-store'
import { humanSessionStore } from '@/services/human-session'
import { getServerUrl, setServerUrl } from '@/services/server-url'

export type AppStatus = 'init' | 'loading' | 'setup' | 'bootstrap' | 'login' | 'ready' | 'error'
export type AuthScreenMode = 'bootstrap' | 'login' | 'invite' | 'reset'
export interface AuthScreenDraft {
  mode: AuthScreenMode
  email: string
  displayName: string
  code: string
  password: string
  confirmPassword: string
  error: string
}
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
  authDraft: AuthScreenDraft | null
  user: HumanUser | null
  serverBuild: ServerBuildState
  setupCanGoBack: boolean
  retry(): void
  handleSetupComplete(url: string): void
  cancelServerSwitch(): void
  clearAuthDraft(): void
  establishSession(result: HumanSessionResult): Promise<void>
  refreshUser(): Promise<void>
  logout(): Promise<void>
  switchServer(authDraft?: AuthScreenDraft): void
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
  const tokenRef = useRef<string | null>(null)
  const setupReturnStatusRef = useRef<AppStatus | null>(null)
  const authDraftRef = useRef<AuthScreenDraft | null>(null)
  const [setupCanGoBack, setSetupCanGoBack] = useState(false)

  // 备份状态 RPC 仅超管：按当前登录人同步 store 门禁，非超管不请求。
  useEffect(() => {
    if (user?.isSuperAdmin === true) useBackupStatusStore.getState().setEnabled(true)
    else useBackupStatusStore.getState().reset()
  }, [user?.isSuperAdmin])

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
        if (!client) throw new Error('服务器客户端初始化失败')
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
      setupReturnStatusRef.current = null
      authDraftRef.current = null
      setSetupCanGoBack(false)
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
      if (!client) throw new Error('服务器客户端初始化失败')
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
        if (cause instanceof SdkError && isHumanSessionInvalidationCode(cause.code)) {
          // The authenticated transport has already entered the central
          // invalidation path. Avoid a second token/store cleanup here.
          return
        }
        throw cause
      }
    } catch (cause) {
      if (generationRef.current !== generation) return
      setError(errorText(cause))
      setStatus('error')
    }
  }, [enterProduct, probeServerInfo])

  useEffect(() => {
    void init()
    return () => {
      generationRef.current++
    }
  }, [init])

  const expireSession = useCallback((code: string): void => {
    const url = getServerUrl()
    ++generationRef.current
    tokenRef.current = null
    clearAppData()
    setUser(null)
    setError(null)
    setAuthMessage(invalidSessionMessage(code))
    setStatus('login')
    void disconnectRealtime().catch(() => undefined)
    if (url) void humanSessionStore.remove(url).catch(() => undefined)
  }, [])

  useEffect(
    () =>
      onHumanSessionInvalid(({ error: sdkError, client, credential }) => {
        if (client !== getClient() || credential !== tokenRef.current) return
        expireSession(sdkError.code)
      }),
    [expireSession],
  )

  const establishSession = useCallback(
    async (result: HumanSessionResult) => {
      const url = getServerUrl()
      if (!url) throw new Error('服务器地址不存在')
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
          setError(errorText(cause))
          setStatus('error')
        }
        throw cause
      }
    },
    [enterProduct],
  )

  const refreshUser = useCallback(async () => {
    const client = getClient()
    if (!client) return
    const me = await client.auth.me()
    setUser(me.user)
  }, [])

  const logout = useCallback(async () => {
    const url = getServerUrl()
    const client = getClient()
    const token = tokenRef.current
    tokenRef.current = null
    ++generationRef.current
    clearAppData()
    setUser(null)
    setError(null)
    setAuthMessage(null)
    setStatus('login')
    void disconnectRealtime().catch(() => undefined)
    if (client && token) void client.auth.logout(token).catch(() => undefined)
    if (url) await humanSessionStore.remove(url).catch(() => undefined)
  }, [])

  const switchServer = useCallback(
    (authDraft?: AuthScreenDraft) => {
      if (status === 'setup') return
      setupReturnStatusRef.current = status
      authDraftRef.current = authDraft ?? null
      setSetupCanGoBack(true)
      ++generationRef.current
      setStatus('setup')
    },
    [status],
  )

  const cancelServerSwitch = useCallback(() => {
    const returnStatus = setupReturnStatusRef.current
    if (!returnStatus) return
    setupReturnStatusRef.current = null
    setSetupCanGoBack(false)
    setStatus(returnStatus)
  }, [])

  const handleSetupComplete = useCallback(
    (url: string) => {
      setupReturnStatusRef.current = null
      authDraftRef.current = null
      setSetupCanGoBack(false)
      tokenRef.current = null
      ++generationRef.current
      setServerUrl(url)
      initClient(url)
      clearAppData()
      setUser(null)
      setError(null)
      setAuthMessage(null)
      setServerBuild({ state: 'loading' })
      void init()
    },
    [init],
  )

  const clearAuthDraft = useCallback(() => {
    authDraftRef.current = null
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
    authDraft: authDraftRef.current,
    user,
    serverBuild,
    setupCanGoBack,
    retry: () => void init(),
    handleSetupComplete,
    cancelServerSwitch,
    clearAuthDraft,
    establishSession,
    refreshUser,
    logout,
    switchServer,
    refreshServerInfo,
  }
}
