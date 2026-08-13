import { AlertCircle, Bluetooth, LoaderCircle, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { ProvisioningHeader } from '@/components/provisioning-header'
import { Button } from '@/components/ui/button'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import type { BleTransport, NearbyDevice } from '@/features/provisioning/ble/transport'
import { admissionFailureMessage, stableAdmissionFailureCode } from '@/features/provisioning/errors'
import {
  beginProvisioningSession,
  clearProvisioningClient,
  setProvisioningDevice,
  setProvisioningTransport,
} from '@/features/provisioning/session'
import { useProvisioningStore } from '@/services/provisioning-store'
import { isCapacitor } from '@/utils/platform'

/** Discovery shell. Transport wiring is intentionally kept outside existing daemon state. */
const STOP_SCAN_TIMEOUT_MS = 4_000
type ScanPhase = 'idle' | 'preparing' | 'starting' | 'active' | 'stopping' | 'unknown'
interface ConnectionSheetState {
  device: NearbyDevice
  phase: 'connecting' | 'failed'
  message: string
  needsScanStop: boolean
}

export function DeviceDiscover({ transport }: { transport: BleTransport }) {
  const navigate = useNavigate()
  const [devices, setDevices] = useState<NearbyDevice[]>([])
  const [isScanning, setIsScanning] = useState(false)
  const [isSelecting, setIsSelecting] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [settingsAction, setSettingsAction] = useState<
    'bluetooth' | 'permission' | 'location' | null
  >(null)
  const [connectionSheet, setConnectionSheet] = useState<ConnectionSheetState | null>(null)
  const scanTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const devicesRef = useRef<NearbyDevice[]>([])
  const scanGeneration = useRef(0)
  const scanPhase = useRef<ScanPhase>('idle')
  const stopPromise = useRef<Promise<boolean> | null>(null)
  const setConnection = useProvisioningStore((state) => state.setConnection)
  const admissionFailure = useProvisioningStore((state) => state.admissionFailure)

  const stopScan = useCallback((): Promise<boolean> => {
    if (stopPromise.current) return stopPromise.current
    const phase = scanPhase.current
    const generation = ++scanGeneration.current
    if (scanTimer.current) clearTimeout(scanTimer.current)
    scanTimer.current = null
    if (useProvisioningStore.getState().connection === 'discovering') setConnection('idle')
    if (phase === 'idle' || phase === 'preparing') {
      scanPhase.current = 'idle'
      setIsScanning(false)
      return Promise.resolve(true)
    }
    scanPhase.current = 'stopping'
    setIsScanning(false)
    const stopping = acknowledgeStop(transport, generation, scanGeneration, scanPhase)
    stopPromise.current = stopping
    void stopping.finally(() => {
      if (stopPromise.current === stopping) stopPromise.current = null
    })
    return stopping
  }, [setConnection, transport])

  useEffect(
    () => () => {
      void stopScan()
    },
    [stopScan],
  )

  useEffect(() => {
    const stopWhenHidden = () => {
      if (document.visibilityState !== 'visible') void stopScan()
    }
    document.addEventListener('visibilitychange', stopWhenHidden)

    let disposed = false
    let listener: { remove: () => Promise<void> } | undefined
    if (isCapacitor()) {
      void import('@capacitor/app')
        .then(({ App }) =>
          App.addListener('appStateChange', ({ isActive }) => {
            if (!isActive) void stopScan()
          }),
        )
        .then((handle) => {
          if (disposed) void handle.remove().catch(() => undefined)
          else listener = handle
        })
        .catch(() => undefined)
    }

    return () => {
      disposed = true
      document.removeEventListener('visibilitychange', stopWhenHidden)
      if (listener) void listener.remove().catch(() => undefined)
    }
  }, [stopScan])

  const startScan = async () => {
    useProvisioningStore.getState().setAdmissionFailure(null)
    const stopped = await stopScan()
    if (!stopped) {
      setMessage('停止查找失败，请重试。')
      return
    }
    const generation = ++scanGeneration.current
    scanPhase.current = 'preparing'
    setMessage(null)
    setSettingsAction(null)
    setConnection('discovering')
    setDevices([])
    devicesRef.current = []
    setIsScanning(true)
    try {
      await transport.initialize()
      if (scanGeneration.current !== generation) return
      const enabled = await transport.isEnabled()
      if (scanGeneration.current !== generation) return
      if (!enabled) {
        scanPhase.current = 'idle'
        setConnection('idle')
        setMessage('请先打开蓝牙以查找附近设备。')
        setSettingsAction('bluetooth')
        setIsScanning(false)
        return
      }
      let locationEnabled = true
      if (requiresLegacyLocation() && transport.isLocationEnabled) {
        locationEnabled = await transport.isLocationEnabled()
        if (scanGeneration.current !== generation) return
      }
      if (!locationEnabled) {
        scanPhase.current = 'idle'
        setConnection('idle')
        setMessage('请打开位置信息以查找附近设备。')
        setSettingsAction('location')
        setIsScanning(false)
        return
      }
      scanPhase.current = 'starting'
      await transport.scan((device) => {
        if (scanGeneration.current !== generation) return
        setDevices((current) => {
          const index = current.findIndex((item) => item.connectionId === device.connectionId)
          const next =
            index < 0
              ? [...current, device]
              : current.map((item, itemIndex) => (itemIndex === index ? device : item))
          devicesRef.current = next
          return next
        })
      })
      if (scanGeneration.current !== generation) return
      scanPhase.current = 'active'
      scanTimer.current = setTimeout(() => {
        if (scanGeneration.current !== generation) return
        void stopScan().then((acknowledged) => {
          if (!acknowledged) {
            setMessage('停止查找失败，请重试。')
            return
          }
          if (devicesRef.current.length === 0) setMessage('未找到设备，请靠近设备后再次查找。')
        })
      }, 15_000)
    } catch (error) {
      if (scanGeneration.current !== generation) return
      scanPhase.current = 'idle'
      setConnection('idle')
      const failure = discoveryFailure(error)
      setMessage(failure.message)
      setSettingsAction(failure.settingsAction)
      setIsScanning(false)
    }
  }

  const connectDevice = async (device: NearbyDevice, needsScanStop: boolean) => {
    if (isSelecting) return
    setIsSelecting(true)
    useProvisioningStore.getState().setAdmissionFailure(null)
    setConnectionSheet({
      device,
      phase: 'connecting',
      message: needsScanStop ? '正在准备连接…' : '正在建立安全连接，请保持靠近设备。',
      needsScanStop,
    })
    if (needsScanStop) {
      const stopped = await stopScan()
      if (!stopped) {
        setConnectionSheet({
          device,
          phase: 'failed',
          message: '暂时无法停止设备查找，请重试。',
          needsScanStop: true,
        })
        setIsSelecting(false)
        return
      }
    }
    setProvisioningTransport(transport)
    setProvisioningDevice(device)
    useProvisioningStore.getState().setDeviceName(device.name)
    useProvisioningStore.getState().setConnection('connecting')
    setConnectionSheet({
      device,
      phase: 'connecting',
      message: '正在建立安全连接，请保持靠近设备。',
      needsScanStop: false,
    })
    try {
      await beginProvisioningSession(transport, device)
      navigate('/devices/connect')
    } catch (error) {
      setConnectionSheet({
        device,
        phase: 'failed',
        message: connectionFailureMessage(error),
        needsScanStop: false,
      })
      setIsSelecting(false)
    }
  }

  const chooseAnotherDevice = async () => {
    if (connectionSheet?.phase === 'connecting') return
    await clearProvisioningClient()
    useProvisioningStore.getState().setAdmissionFailure(null)
    useProvisioningStore.getState().setConnection('idle')
    setConnectionSheet(null)
    setIsSelecting(false)
  }

  const openSettings = (open: (() => Promise<void>) | undefined) => {
    if (!open) return
    void open().catch(() => setMessage('无法打开系统设置，请手动完成后返回应用。'))
  }

  return (
    <main className="flex flex-1 flex-col bg-background">
      <ProvisioningHeader
        title="安装电脑"
        backDisabled={isSelecting || connectionSheet?.phase === 'connecting'}
        onBack={() => {
          void stopScan()
          navigate('/home?tab=profile')
        }}
      />
      <section className="flex flex-1 flex-col items-center px-6 pt-14 text-center">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary/10 text-primary">
          <Bluetooth size={30} />
        </div>
        <h2 className="mt-5 text-xl font-semibold">查找附近设备</h2>
        <p className="mt-2 max-w-xs text-sm leading-6 text-muted-foreground">
          请靠近需要完成安装的 Ubuntu 电脑，然后开始查找。
        </p>
        <Button
          className="mt-7 w-full max-w-sm gap-2"
          disabled={isScanning || isSelecting}
          onClick={startScan}
        >
          <RefreshCw size={18} /> 开始查找
        </Button>
        {admissionFailure && (
          <p className="mt-4 text-sm text-muted-foreground">
            {admissionFailureMessage(admissionFailure)}
          </p>
        )}
        {message && <p className="mt-4 text-sm text-muted-foreground">{message}</p>}
        {settingsAction === 'bluetooth' && transport.openBluetoothSettings && (
          <Button
            variant="outline"
            className="mt-3"
            onClick={() => openSettings(transport.openBluetoothSettings)}
          >
            打开蓝牙设置
          </Button>
        )}
        {settingsAction === 'permission' && transport.openAppSettings && (
          <Button
            variant="outline"
            className="mt-3"
            onClick={() => openSettings(transport.openAppSettings)}
          >
            前往系统设置
          </Button>
        )}
        {settingsAction === 'location' && transport.openLocationSettings && (
          <Button
            variant="outline"
            className="mt-3"
            onClick={() => openSettings(transport.openLocationSettings)}
          >
            打开位置信息设置
          </Button>
        )}
        {isScanning && <p className="mt-4 text-sm text-muted-foreground">正在查找附近设备…</p>}
        {isSelecting && <p className="mt-4 text-sm text-muted-foreground">正在准备连接设备…</p>}
        {devices.length > 0 && (
          <ul
            aria-label="附近设备"
            className="mt-6 w-full max-w-sm divide-y divide-border overflow-hidden rounded-xl border border-border text-left"
          >
            {devices.map((device) => (
              <li key={device.connectionId}>
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left active:bg-muted"
                  disabled={isSelecting}
                  onClick={() => void connectDevice(device, true)}
                >
                  <span className="min-w-0 break-words text-[16px]">{device.name}</span>
                  <span className="shrink-0 text-sm text-muted-foreground">
                    {signalLabel(device.rssi)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <Drawer
        open={connectionSheet !== null}
        onOpenChange={(open) => {
          if (!open && connectionSheet?.phase === 'failed') void chooseAnotherDevice()
        }}
      >
        <DrawerContent>
          <DrawerHeader className="pb-3 text-center">
            <div
              className={`mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full ${
                connectionSheet?.phase === 'failed'
                  ? 'bg-destructive/10 text-destructive'
                  : 'bg-primary/10 text-primary'
              }`}
            >
              {connectionSheet?.phase === 'failed' ? (
                <AlertCircle aria-hidden="true" size={26} />
              ) : (
                <LoaderCircle aria-hidden="true" className="animate-spin" size={26} />
              )}
            </div>
            <DrawerTitle>
              {connectionSheet?.phase === 'failed'
                ? '连接未完成'
                : `正在连接 ${connectionSheet?.device.name ?? 'Ubuntu 设备'}`}
            </DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              {connectionSheet?.message}
            </DrawerDescription>
            {connectionSheet?.device.rssi != null && (
              <p className="mt-2 text-xs text-muted-foreground">
                当前{signalLabel(connectionSheet.device.rssi)}，连接时请保持手机靠近设备。
              </p>
            )}
          </DrawerHeader>
          {connectionSheet?.phase === 'failed' && (
            <div className="space-y-3 px-5 pb-6 pt-2">
              <Button
                className="w-full"
                onClick={() =>
                  void connectDevice(connectionSheet.device, connectionSheet.needsScanStop)
                }
              >
                重试连接
              </Button>
              <Button
                variant="outline"
                className="w-full"
                onClick={() => void chooseAnotherDevice()}
              >
                选择其他设备
              </Button>
            </div>
          )}
        </DrawerContent>
      </Drawer>
    </main>
  )
}

function connectionFailureMessage(error: unknown): string {
  const code = stableAdmissionFailureCode(error)
  if (code === 'transport.pairing_required') return '配对未完成，请在系统配对提示中确认后重试。'
  if (code === 'transport.timeout') return '连接超时，请靠近设备后重试。'
  if (code === 'transport.disconnected') return '连接已断开，请靠近设备后重试。'
  return admissionFailureMessage(code) ?? '暂时无法连接设备，请重试。'
}

function acknowledgeStop(
  transport: BleTransport,
  generation: number,
  scanGeneration: { current: number },
  scanPhase: { current: ScanPhase },
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (acknowledged: boolean) => {
      if (settled) return
      settled = true
      window.clearTimeout(timeout)
      if (scanGeneration.current === generation)
        scanPhase.current = acknowledged ? 'idle' : 'unknown'
      resolve(acknowledged)
    }
    const timeout = window.setTimeout(() => finish(false), STOP_SCAN_TIMEOUT_MS)
    try {
      void Promise.resolve(transport.stopScan()).then(
        () => finish(true),
        () => finish(false),
      )
    } catch {
      finish(false)
    }
  })
}

function discoveryFailure(error: unknown): {
  message: string
  settingsAction: 'permission' | null
} {
  const code = error instanceof Error ? error.message : ''
  if (code === 'transport.unsupported')
    return { message: '此手机不支持附近设备连接。', settingsAction: null }
  if (code === 'transport.permission_denied')
    return { message: '需要附近设备权限才能查找设备。', settingsAction: 'permission' }
  if (code === 'transport.scan_failed')
    return { message: '暂时无法查找设备，请稍后重试。', settingsAction: null }
  return { message: '暂时无法查找设备，请稍后重试。', settingsAction: null }
}

function requiresLegacyLocation(): boolean {
  const match = /Android\s+(\d+)/i.exec(navigator.userAgent)
  return match ? Number(match[1]) <= 11 : false
}

function signalLabel(rssi: number | null): string {
  if (rssi === null) return '信号未知'
  if (rssi >= -60) return '信号强'
  if (rssi >= -75) return '信号中'
  return '信号弱'
}
