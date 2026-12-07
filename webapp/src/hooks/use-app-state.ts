import { useCallback, useEffect, useRef, useState } from 'react'
import { errorText } from '@/lib/sdk'
import { createClient } from '@/lib/sdk/client'
import { isHumanSessionInvalidationCode, SdkError } from '@/lib/sdk/errors'
import type { HumanSessionResult, HumanUser } from '@/lib/sdk/modules/auth'
import { type ServerHealth, serverHealthState } from '@/lib/sdk/modules/server'
import { serverHealthMessage } from '@/lib/server-health-copy'
import {
  disconnectRealtime,
  ensureConnected,
  getClient,
  initClient,
  onHumanSessionInvalid,
} from '@/services/agent-client'
import { clearAppData, refreshAppData } from '@/services/app-data'
import { startCloudConfig } from '@/services/cloud-config'
import { ServerAddressError } from '@/services/connect-error'
import { controlPlane } from '@/services/control-plane'
import { humanSessionStore } from '@/services/human-session'
import { ensureLocalComputerAccess, isLocalBusinessUrl } from '@/services/local-computer'
import {
  hasLocalRuntime,
  isLocalServerUrl,
  type LocalAddress,
  localRuntime,
  resolveLocalServerUrl,
} from '@/services/local-runtime'
import { applyServerHealth } from '@/services/server-features-store'
import { startServerHealthPolling, stopServerHealthPolling } from '@/services/server-health-store'
import { rememberServerId } from '@/services/server-identity'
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
  connectServer(url: string): Promise<void>
  changeServer(): Promise<void>
  /** 离开当前服务器：先停本机服务与接入器，再清登录态与地址。 */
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

/**
 * 离开本机运行环境：停本机服务器、卸载接入器。连接 / 更换服务器前调用，
 * 保证一台设备只连一台服务器；不按 URL 字符串判断后台配置。
 */
async function detachLocalRuntime(): Promise<void> {
  if (isTauri()) {
    const local = await controlPlane.localServerStatus().catch(() => null)
    if (local?.installed && local.running) {
      try {
        await controlPlane.localServerStop()
      } catch (cause) {
        throw new Error(`停止本机服务端失败：${errorText(cause)}`)
      }
    }
    const status = await controlPlane.status().catch(() => null)
    if (status?.configured) {
      try {
        await controlPlane.uninstallDaemon()
      } catch (cause) {
        throw new Error(`卸载接入器失败：${errorText(cause)}`)
      }
    }
    return
  }
  if (hasLocalRuntime()) {
    const status = await localRuntime.status().catch(() => null)
    if (status && status.daemon.state !== 'unconfigured') {
      try {
        await localRuntime.uninstallDaemon()
      } catch (cause) {
        throw new Error(`卸载接入器失败：${errorText(cause)}`)
      }
    }
    if (status?.server.state === 'running') {
      try {
        await localRuntime.stopServer()
      } catch (cause) {
        throw new Error(`停止本机服务端失败：${errorText(cause)}`)
      }
    }
  }
}

async function readLocalRuntimeTarget(): Promise<{
  publicUrl?: string | null
  addresses?: LocalAddress[] | null
} | null> {
  if (isTauri()) {
    const local = await controlPlane.localServerStatus().catch(() => null)
    return local ? { publicUrl: local.publicUrl } : null
  }
  if (hasLocalRuntime()) {
    const local = await localRuntime.status().catch(() => null)
    return local ? { addresses: local.server.addresses } : null
  }
  return null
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
          rememberServerId(url, health.serverId)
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
    let url = getServerUrl()
    // 本机模式冷启动：登录码只在 handleSetupComplete 时进内存，桌面也要从控制面带回。
    let localBootstrapCode: string | null = null
    // 启动对账只处理业务地址：不按 daemon.serverUrl 字符串清接入器配置。
    try {
      if (isTauri()) {
        const [local, daemon] = await Promise.all([
          controlPlane.localServerStatus(),
          controlPlane.status().catch(() => null),
        ])
        if (!url && daemon?.server_url) url = daemon.server_url
        if (!url && local.running && local.publicUrl) url = local.publicUrl
        if (url && local.publicUrl && isLocalBusinessUrl(url, local.publicUrl))
          localBootstrapCode = local.bootstrapCode
        if (
          url &&
          local.installed &&
          local.running &&
          local.publicUrl &&
          !isLocalBusinessUrl(url, local.publicUrl)
        )
          await controlPlane.localServerStop()
      } else if (hasLocalRuntime()) {
        // 主机版只连本机：服务在跑就固定回环地址（局域网地址只给其他设备看），
        // 没跑就没有可连的地址，交给本机页启动。之前存的远端地址不再采纳。
        const local = await localRuntime.status()
        // 实测：进程被杀时同 UID 的运行环境子进程一起结束（force-stop / kill 都一样），
        // 所以这里只看原生状态；没跑就交回本机页，让用户按自己的节奏启动。
        url = local.server.state === 'running' ? resolveLocalServerUrl(local.server) : null
      }
    } catch {
      // 对账失败不阻断启动；页面/设置页仍可重试。
    }
    if (url && url !== getServerUrl()) setServerUrl(url)
    if (!url) {
      setupReturnStatusRef.current = null
      setSetupCanGoBack(false)
      setStatus('setup')
      setServerBuild({ state: 'unavailable' })
      // 没有服务器地址也要拉 manifest（公告/联系方式）；client/start 按 noServer 上报。
      startCloudConfig()
      return
    }
    setStatus('loading')
    setError(null)
    setAuthMessage(null)
    setUser(null)
    try {
      // client/start 复用这次 health：缓存命中不等，缓存为空最多等 2 秒；不新增请求。
      const healthPromise = probeServerInfo(generation)
      startCloudConfig({ serverHealth: healthPromise })
      let health = await healthPromise
      if (generationRef.current !== generation || !health) return
      const client = getClient()
      if (!client) throw new Error('服务器客户端初始化失败')
      // 「初始化中」不是错误：服务端起来后要跑迁移与初始化，正常只要几百毫秒。
      // 这里原地等它，不要把人推到错误页（§5：初始化中＝等待、不显示错误）。
      const waitDeadline = Date.now() + 10_000
      while (
        (serverHealthState(health) === 'database_initializing' ||
          serverHealthState(health) === 'initializing') &&
        Date.now() < waitDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 300))
        if (generationRef.current !== generation) return
        health = await client.server.health()
      }
      // 机器侧没就绪就停在这里：数据库连不上 / 迁移中 / 初始化失败都要在进入产品前说清，
      // 否则用户会先看到一串 503 才明白服务不能用。
      // 例外：已经有可登录管理员时，「服务初始化失败」只说明机器侧第二阶段（登录凭据 /
      // 预创建管理员）没做完，库和业务接口仍然可用；把人挡在错误页会连登录都做不到。
      const state = serverHealthState(health)
      const loginableAfterInitializationFailure =
        state === 'initialization_failed' && health.initialized === true
      if (
        (state !== 'ready' && !loginableAfterInitializationFailure) ||
        health.initialized === null
      ) {
        setStatus('error')
        setError(serverHealthMessage(health))
        return
      }
      if (!health.initialized) {
        // 冷启动：登录码只在 handleSetupComplete 时进内存。设置管理员密码前杀掉 App 再打开，
        // 要从控制面带回（管理员被认领后原生给 null，不会泄漏）。
        if (hasLocalRuntime()) {
          const local = await localRuntime.status().catch(() => null)
          if (local?.server.bootstrapCode) setBootstrapCode(local.server.bootstrapCode)
        } else if (localBootstrapCode) {
          setBootstrapCode(localBootstrapCode)
        }
        setStatus('bootstrap')
        return
      }
      const token = await humanSessionStore.get(url)
      if (generationRef.current !== generation) return
      if (!token) {
        tokenRef.current = null
        // 同上：初始化失败但已有管理员，登录页要说明「服务可用、初始化待重试」。
        if (loginableAfterInitializationFailure) setAuthMessage(serverHealthMessage(health))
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

  // 全局唯一的健康轮询：本机页、首屏告警、登录后的状态判断共用这一份结论。
  // 15 秒 > 10 秒请求超时，单飞天然不重叠；失败连续两次才判故障（弱网抖动不算）。
  useEffect(() => {
    if (status === 'init' || status === 'loading' || status === 'setup') return
    const client = getClient()
    if (!client) return
    startServerHealthPolling(() => client.server.health())
    return () => stopServerHealthPolling()
  }, [status])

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
        // 登录成功后补一次 server/health：换服务器走的是 connectServer → establishSession，
        // 这条路径不会再跑 init()；不探测的话 serverBuild 会停在 changeServer 写入的「不可用」，
        // 关于页的服务器版本与下载入口就都拿不到。
        await probeServerInfo(generation).catch(() => undefined)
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
    [enterProduct, probeServerInfo],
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

  /**
   * 连接服务器：只负责探通地址并落地址，之后由 init() 按服务器状态决定
   * 进「设置管理员密码」还是「登录」。连接和登录是两个界面，这里不做登录。
   */
  const connectServer = useCallback(
    async (input: string) => {
      let url: string
      try {
        url = normalizeServerUrl(input)
      } catch (cause) {
        throw new ServerAddressError(errorText(cause))
      }
      const local = await readLocalRuntimeTarget()
      const isLocalTarget =
        isLocalServerUrl(url) ||
        Boolean(local?.publicUrl && isLocalBusinessUrl(url, local.publicUrl)) ||
        isLocalServerUrl(url, local?.addresses)
      if (!isLocalTarget) await detachLocalRuntime()
      const client = createClient({ url, requestTimeoutMs: 10_000 })
      try {
        const health = await client.server.health().catch((cause) => {
          throw new ServerAddressError(errorText(cause))
        })
        rememberServerId(url, health.serverId)
      } finally {
        await client.close().catch(() => undefined)
      }
      handleSetupComplete(url)
    },
    [handleSetupComplete],
  )

  const changeServer = useCallback(async () => {
    await detachLocalRuntime()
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
   * 本机服务就会留在后台跑。所以先停服务（含接入器），再走换服务器。
   */
  const leaveServer = useCallback(async () => {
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
