import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { errorText } from '@/lib/sdk'
import {
  type ControlPlaneStatus,
  controlPlane,
  type DesktopSettings,
  type LocalServerStatus,
  type SharingStatus,
} from '@/services/control-plane'
import { ensureLocalComputerAccess } from '@/services/local-computer'
import {
  type ConfiguredComputerState,
  connectRemoteComputer,
  RemoteConnectError,
  readConfiguredComputer,
} from '@/services/remote-computer'
import { getServerUrl } from '@/services/server-url'
import type { Failure, LocalFailure } from './control-panel-model'
import { isEnvUnsupported } from './env-unsupported'

/** 控制面的全部状态、刷新、轮询与动作；页面与两个面板都只消费这里的结果。 */
export function useControlPanel() {
  const appRuntime = useOptionalAppRuntime()
  const navigate = useNavigate()
  const [status, setStatus] = useState<ControlPlaneStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [localServer, setLocalServer] = useState<LocalServerStatus | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [desktopSettings, setDesktopSettings] = useState<DesktopSettings | null>(null)
  const [sharing, setSharing] = useState<SharingStatus | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [connectFailure, setConnectFailure] = useState<RemoteConnectError | null>(null)
  const [configuredState, setConfiguredState] = useState<ConfiguredComputerState | null>(null)
  const [localFailure, setLocalFailure] = useState<LocalFailure | null>(null)
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const retryComputerIdRef = useRef<number | null>(null)
  const busyRef = useRef<string | null>(null)
  busyRef.current = busy

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await controlPlane.status())
      setStatusError(null)
      return true
    } catch (cause) {
      setStatusError(errorText(cause))
      return false
    }
  }, [])

  const refreshLocalServer = useCallback(async () => {
    try {
      setLocalServer(await controlPlane.localServerStatus())
      setLocalError(null)
      return true
    } catch (cause) {
      setLocalError(errorText(cause))
      return false
    }
  }, [])

  const refreshSettings = useCallback(async () => {
    try {
      setDesktopSettings(await controlPlane.desktopSettings())
    } catch {
      setDesktopSettings(null)
    }
  }, [])

  const refreshSharing = useCallback(async () => {
    try {
      setSharing(await controlPlane.sharingStatus())
    } catch {
      setSharing(null)
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
    void refreshLocalServer()
    void refreshSettings()
    void refreshSharing()
  }, [refreshStatus, refreshLocalServer, refreshSettings, refreshSharing])

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden || busyRef.current) return
      void refreshStatus()
    }, 4000)
    return () => window.clearInterval(timer)
  }, [refreshStatus])

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden || busyRef.current) return
      void refreshLocalServer()
    }, 15000)
    return () => window.clearInterval(timer)
  }, [refreshLocalServer])

  useEffect(() => {
    if (localServer?.running) setLocalFailure(null)
  }, [localServer?.running])

  // 已配置时回读电脑：先比 server_url，再 get 校验 owner；不在页面里猜。
  // 用 key + ref 只在配置身份变化时回读，不跟着 4 秒状态轮询重复 get。
  const configuredStatusRef = useRef(status)
  configuredStatusRef.current = status
  const configuredUserRef = useRef(appRuntime?.user ?? null)
  configuredUserRef.current = appRuntime?.user ?? null
  const configuredKey = `${status?.configured ? 1 : 0}|${status?.server_url ?? ''}|${status?.computer_id ?? ''}|${appRuntime?.user?.id ?? ''}|${appRuntime?.user?.isSuperAdmin ? 1 : 0}`
  useEffect(() => {
    if (!configuredKey) return
    const currentStatus = configuredStatusRef.current
    const currentUser = configuredUserRef.current
    const url = getServerUrl()
    if (!currentStatus?.configured || !url) {
      setConfiguredState(null)
      return
    }
    let cancelled = false
    setConfiguredState(null)
    void readConfiguredComputer({ status: currentStatus, serverUrl: url, user: currentUser })
      .then((next) => {
        if (!cancelled) setConfiguredState(next)
      })
      .catch(() => {
        if (!cancelled) setConfiguredState({ kind: 'unknown' })
      })
    return () => {
      cancelled = true
    }
  }, [configuredKey])

  useEffect(() => {
    if (status?.configured) setConnectFailure(null)
  }, [status?.configured])

  const enterBusiness = useCallback(
    (next: LocalServerStatus) => {
      if (!next.publicUrl || getServerUrl()) return
      appRuntime?.handleSetupComplete(next.publicUrl, next.bootstrapCode ?? undefined)
      navigate('/')
    },
    [appRuntime, navigate],
  )

  const installLocal = useCallback(async () => {
    if (busyRef.current) return
    setBusy('install')
    setLocalFailure(null)
    setFailure(null)
    try {
      const next = await controlPlane.localServerInstall()
      setLocalServer(next)
      const url = getServerUrl()
      if (url) await ensureLocalComputerAccess(url).catch(() => undefined)
      else enterBusiness(next)
    } catch (cause) {
      setLocalFailure({
        kind: 'install',
        detail: errorText(cause),
        envUnsupported: isEnvUnsupported(cause),
      })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [enterBusiness, refreshStatus])

  const startLocal = useCallback(async () => {
    if (busyRef.current) return
    setBusy('start')
    setLocalFailure(null)
    setFailure(null)
    try {
      const next = await controlPlane.localServerStart()
      setLocalServer(next)
      const url = getServerUrl()
      if (url) await ensureLocalComputerAccess(url).catch(() => undefined)
      else enterBusiness(next)
    } catch (cause) {
      setLocalFailure({
        kind: 'start',
        detail: errorText(cause),
        envUnsupported: isEnvUnsupported(cause),
      })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [enterBusiness, refreshStatus])

  const stopLocal = useCallback(async () => {
    if (busyRef.current || !status) return
    setBusy('stop')
    setFailure(null)
    try {
      if (status.configured) await controlPlane.stopDaemon()
      setLocalServer(await controlPlane.localServerStop())
    } catch (cause) {
      setFailure({
        summary: '停止失败',
        description: '服务可能还在运行。',
        detail: errorText(cause),
      })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [refreshStatus, status])

  const reconnectDaemon = useCallback(async () => {
    if (busyRef.current) return
    setBusy('reconnect')
    setFailure(null)
    try {
      const url = getServerUrl()
      if (url) await ensureLocalComputerAccess(url)
      else await controlPlane.restartDaemon()
    } catch (cause) {
      setFailure({
        summary: '重新接入失败',
        description: '接入状态可能没有变化。',
        detail: errorText(cause),
      })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [refreshStatus])

  const connectOneClick = useCallback(async () => {
    if (busyRef.current) return
    const user = appRuntime?.user
    const url = getServerUrl()
    if (!user || !url) return
    busyRef.current = 'one-click'
    setBusy('one-click')
    setFailure(null)
    setConnectFailure(null)
    try {
      await connectRemoteComputer({
        serverUrl: url,
        user,
        computerId: retryComputerIdRef.current,
      })
      retryComputerIdRef.current = null
      await refreshStatus()
    } catch (cause) {
      if (cause instanceof RemoteConnectError) {
        retryComputerIdRef.current = cause.computerId
        setConnectFailure(cause)
        if (cause.kind === 'already-configured') void refreshStatus()
      } else {
        retryComputerIdRef.current = null
        setConnectFailure(
          new RemoteConnectError({
            kind: 'create',
            summary: '接入没有完成。',
            detail: errorText(cause),
          }),
        )
      }
    } finally {
      busyRef.current = null
      setBusy(null)
    }
  }, [appRuntime?.user, refreshStatus])

  const logoutToSwitchAccount = useCallback(async () => {
    if (busyRef.current) return
    busyRef.current = 'connect-logout'
    setBusy('connect-logout')
    setConnectFailure(null)
    try {
      await appRuntime?.logout()
      navigate('/home')
    } finally {
      busyRef.current = null
      setBusy(null)
    }
  }, [appRuntime, navigate])

  const startDaemon = useCallback(async () => {
    if (busyRef.current) return
    setBusy('daemon-start')
    setFailure(null)
    try {
      await controlPlane.startDaemon()
    } catch (cause) {
      setFailure({
        summary: '启动接入器失败',
        description: '接入器没有启动。',
        detail: errorText(cause),
      })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [refreshStatus])

  const stopDaemon = useCallback(async () => {
    if (busyRef.current) return
    setBusy('daemon-stop')
    setFailure(null)
    try {
      await controlPlane.stopDaemon()
    } catch (cause) {
      setFailure({
        summary: '停止接入器失败',
        description: '接入器可能还在运行。',
        detail: errorText(cause),
      })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [refreshStatus])

  const toggleSharing = useCallback(
    async (next: boolean) => {
      if (busyRef.current) return
      setBusy('sharing')
      setFailure(null)
      try {
        setSharing(next ? await controlPlane.enableSharing() : await controlPlane.disableSharing())
      } catch (cause) {
        setFailure({
          summary: '共享设置失败',
          description: '开关没有变化。',
          detail: errorText(cause),
        })
        await refreshSharing()
      } finally {
        setBusy(null)
      }
    },
    [refreshSharing],
  )

  const toggleKeepAwake = useCallback(
    async (enabled: boolean) => {
      if (busyRef.current) return
      setBusy('settings')
      setFailure(null)
      try {
        await controlPlane.setKeepAwake(enabled)
        await refreshSettings()
      } catch (cause) {
        setFailure({
          summary: '保存设置失败',
          description: '设置没有保存。',
          detail: errorText(cause),
        })
        await refreshSettings()
      } finally {
        setBusy(null)
      }
    },
    [refreshSettings],
  )

  const toggleRunAsAdmin = useCallback(
    async (enabled: boolean) => {
      if (busyRef.current) return
      setBusy('settings')
      setFailure(null)
      try {
        await controlPlane.setRunAsAdmin(enabled)
        await refreshSettings()
        await refreshStatus()
      } catch (cause) {
        setFailure({
          summary: '保存设置失败',
          description: '设置没有保存。',
          detail: errorText(cause),
        })
        await refreshSettings()
      } finally {
        setBusy(null)
      }
    },
    [refreshSettings, refreshStatus],
  )

  const manualRefresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      const [okStatus, okLocal] = await Promise.all([refreshStatus(), refreshLocalServer()])
      void refreshSettings()
      void refreshSharing()
      if (okStatus && okLocal) toast.success('已刷新')
      else toast.error('刷新失败，请重试。')
    } finally {
      setRefreshing(false)
    }
  }, [refreshLocalServer, refreshSharing, refreshSettings, refreshStatus, refreshing])

  const leave = useCallback(async () => {
    if (busyRef.current) return
    setLeaveOpen(false)
    setBusy('leave')
    setFailure(null)
    try {
      await appRuntime?.leaveServer()
      navigate('/')
    } catch (cause) {
      setFailure({
        summary: '离开失败',
        description: '还在这台服务器上。',
        detail: errorText(cause),
      })
    } finally {
      setBusy(null)
    }
  }, [appRuntime, navigate])

  const dismissFailure = useCallback(() => setFailure(null), [])

  return {
    status,
    statusError,
    localServer,
    localError,
    desktopSettings,
    sharing,
    busy,
    failure,
    dismissFailure,
    connectFailure,
    configuredState,
    localFailure,
    leaveOpen,
    setLeaveOpen,
    refreshing,
    refreshStatus,
    refreshLocalServer,
    manualRefresh,
    installLocal,
    startLocal,
    stopLocal,
    reconnectDaemon,
    connectOneClick,
    logoutToSwitchAccount,
    startDaemon,
    stopDaemon,
    toggleSharing,
    toggleKeepAwake,
    toggleRunAsAdmin,
    leave,
  }
}
