import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { createClient } from '@/lib/sdk/client'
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
import { ServerAddressError } from '@/services/connect-error'
import { controlPlane } from '@/services/control-plane'
import { humanSessionStore } from '@/services/human-session'
import { ensureLocalComputerAccess, sameLocalServer } from '@/services/local-computer'
import { hasLocalRuntime, isLocalServerUrl, localRuntime } from '@/services/local-runtime'
import { applyServerHealth } from '@/services/server-features-store'
import {
  clearServerUrl,
  getServerUrl,
  normalizeServerUrl,
  setServerUrl,
} from '@/services/server-url'
import { isTauri } from '@/utils/platform'

export type AppStatus = 'init' | 'loading' | 'setup' | 'bootstrap' | 'login' | 'ready' | 'error'
export type AuthScreenMode = 'bootstrap' | 'login' | 'invite' | 'reset'
export type ServerBuildState =
  | { state: 'loading' }
  | { state: 'unavailable' }
  | { state: 'ready'; buildId?: string; deployment?: string | null }

interface ServerHealth {
  initialized: boolean
  buildId?: string
  deployment?: string | null
}

export interface AppState {
  status: AppStatus
  error: string | null
  authMessage: string | null
  user: HumanUser | null
  serverBuild: ServerBuildState
  setupCanGoBack: boolean
  bootstrapCode: string | null
  retry(): void
  handleSetupComplete(url: string, bootstrapCode?: string): void
  connectServer(url: string, email: string, password: string): Promise<void>
  changeServer(): Promise<void>
  /** 离开当前服务器：先停本机服务（含守护进程），再清登录态与地址。 */
  leaveServer(): Promise<void>
  cancelServerSwitch(): void
  establishSession(result: HumanSessionResult): Promise<void>
  refreshUser(): Promise<void>
  logout(): Promise<void>
  switchServer(): void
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
  const generationRef = useRef(0)
  const tokenRef = useRef<string | null>(null)
  const setupReturnStatusRef = useRef<AppStatus | null>(null)
  const [setupCanGoBack, setSetupCanGoBack] = useState(false)
  const [bootstrapCode, setBootstrapCode] = useState<string | null>(null)

  // 备份状态 RPC 仅超管：按当前登录人同步 store 门禁，非超管不请求。
  useEffect(() => {
    if (user?.isSuperAdmin === true) useBackupStatusStore.getState().setEnabled(true)
    else useBackupStatusStore.getState().reset()
  }, [user?.isSuperAdmin])

  const probeServerInfo = useCallback(
    (expectedGeneration: number): Promise<ServerHealth | null> => {
      return (async () => {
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
            applyServerHealth(health)
            setServerBuild({
              state: 'ready',
              ...(health.buildId ? { buildId: health.buildId } : {}),
              deployment: health.deployment ?? null,
            })
          }
          return health
        } catch (cause) {
          if (generationRef.current === expectedGeneration) {
            setServerBuild({ state: 'unavailable' })
          }
          throw cause
        }
      })()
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
        void ensureLocalComputerAccess(url).catch(() => undefined)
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
        void ensureLocalComputerAccess(url).catch(() => undefined)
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

  const switchServer = useCallback(() => {
    if (status === 'setup') return
    setupReturnStatusRef.current = status
    setSetupCanGoBack(true)
    ++generationRef.current
    setStatus('setup')
  }, [status])

  const cancelServerSwitch = useCallback(() => {
    const returnStatus = setupReturnStatusRef.current
    if (!returnStatus) return
    setupReturnStatusRef.current = null
    setSetupCanGoBack(false)
    setStatus(returnStatus)
  }, [])

  const handleSetupComplete = useCallback(
    (url: string, code?: string) => {
      setBootstrapCode(code ?? null)
      setupReturnStatusRef.current = null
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

  const connectServer = useCallback(
    async (input: string, email: string, password: string) => {
      let url: string
      try {
        url = normalizeServerUrl(input)
      } catch (cause) {
        throw new ServerAddressError(errorText(cause))
      }
      const client = createClient({ url, requestTimeoutMs: 10_000 })
      try {
        const health = await client.server.health().catch((cause) => {
          throw new ServerAddressError(errorText(cause))
        })
        if (!health.initialized) {
          await client.close().catch(() => undefined)
          handleSetupComplete(url)
          return
        }
        // 未初始化服务器不需要账号：先探 health，再校验登录字段，
        // 否则首次连接没有管理员的服务器会被要求填不存在的账号。
        if (!email.trim()) throw new Error('请输入邮箱')
        if (!password) throw new Error('请输入密码')
        const result = await client.auth.login({ email, password })
        await client.close().catch(() => undefined)
        setServerUrl(url)
        initClient(url)
        await establishSession(result)
      } finally {
        await client.close().catch(() => undefined)
      }
    },
    [establishSession, handleSetupComplete],
  )

  const changeServer = useCallback(async () => {
    if (isTauri()) {
      // 只有当前连的是本机服务端才算离开；换远程 A → 远程 B 不该动本机服务端。
      const local = await controlPlane.localServerStatus().catch(() => null)
      const current = getServerUrl()
      if (
        local?.installed &&
        local.publicUrl &&
        current &&
        sameLocalServer(current, local.publicUrl)
      ) {
        try {
          await controlPlane.localServerStop()
        } catch (cause) {
          throw new Error(`停止本机服务端失败：${errorText(cause)}`)
        }
      }
      const status = await controlPlane.status().catch((cause) => {
        throw new Error(`读取守护进程状态失败：${errorText(cause)}`)
      })
      if (status.configured) {
        try {
          // 卸载而不是停止：只停的话配置和开机自启还在，下次登录会按旧配置连回旧服务器。
          await controlPlane.uninstallDaemon()
        } catch (cause) {
          throw new Error(`卸载守护进程失败：${errorText(cause)}`)
        }
      }
    }
    await logout()
    clearServerUrl()
    ++generationRef.current
    setupReturnStatusRef.current = null
    setSetupCanGoBack(false)
    setBootstrapCode(null)
    setServerBuild({ state: 'unavailable' })
    setStatus('setup')
  }, [logout])

  /**
   * 离开当前服务器。
   *
   * 顺序不能反：changeServer 会先清地址，之后判不出「当前是不是本机」，
   * 本机服务就会留在后台跑。所以先停服务（含守护进程），再走换服务器。
   */
  const leaveServer = useCallback(async () => {
    if (hasLocalRuntime() && isLocalServerUrl(getServerUrl())) {
      await localRuntime.stopServer().catch(() => undefined)
    }
    await changeServer()
  }, [changeServer])

  return {
    status,
    error,
    authMessage,
    user,
    serverBuild,
    setupCanGoBack,
    bootstrapCode,
    retry: () => void init(),
    handleSetupComplete,
    connectServer,
    changeServer,
    leaveServer,
    cancelServerSwitch,
    establishSession,
    refreshUser,
    logout,
    switchServer,
  }
}
