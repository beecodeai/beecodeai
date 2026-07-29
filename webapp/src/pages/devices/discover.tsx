import { Bluetooth, ChevronLeft, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import type { BleTransport, NearbyDevice } from '@/features/provisioning/ble/transport'
import { setProvisioningDevice, setProvisioningTransport } from '@/features/provisioning/session'
import { useProvisioningStore } from '@/services/provisioning-store'
import { isCapacitor } from '@/utils/platform'

/** Discovery shell. Transport wiring is intentionally kept outside existing daemon state. */
export function DeviceDiscover({ transport }: { transport: BleTransport }) {
  const navigate = useNavigate()
  const [devices, setDevices] = useState<NearbyDevice[]>([])
  const [isScanning, setIsScanning] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [settingsAction, setSettingsAction] = useState<
    'bluetooth' | 'permission' | 'location' | null
  >(null)
  const scanTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const devicesRef = useRef<NearbyDevice[]>([])
  const scanGeneration = useRef(0)
  const stopPromise = useRef<Promise<void> | null>(null)
  const setConnection = useProvisioningStore((state) => state.setConnection)

  const stopScan = useCallback((): Promise<void> => {
    scanGeneration.current += 1
    if (scanTimer.current) clearTimeout(scanTimer.current)
    scanTimer.current = null
    setIsScanning(false)
    const stopping = transport.stopScan().catch(() => undefined)
    stopPromise.current = stopping
    void stopping.finally(() => {
      if (stopPromise.current === stopping) stopPromise.current = null
    })
    return stopping
  }, [transport])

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
    await stopPromise.current
    const generation = ++scanGeneration.current
    setMessage(null)
    setSettingsAction(null)
    setConnection('discovering')
    setDevices([])
    devicesRef.current = []
    try {
      await transport.initialize()
      if (scanGeneration.current !== generation) return
      if (!(await transport.isEnabled())) {
        if (scanGeneration.current !== generation) return
        setConnection('idle')
        setMessage('请先打开蓝牙以查找附近设备。')
        setSettingsAction('bluetooth')
        return
      }
      if (scanGeneration.current !== generation) return
      if (
        requiresLegacyLocation() &&
        transport.isLocationEnabled &&
        !(await transport.isLocationEnabled())
      ) {
        if (scanGeneration.current !== generation) return
        setConnection('idle')
        setMessage('请打开位置信息以查找附近设备。')
        setSettingsAction('location')
        return
      }
      setIsScanning(true)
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
      scanTimer.current = setTimeout(() => {
        if (scanGeneration.current !== generation) return
        void stopScan().then(() => {
          if (devicesRef.current.length === 0) setMessage('未找到设备，请靠近设备后再次查找。')
        })
      }, 15_000)
    } catch (error) {
      setConnection('idle')
      const failure = discoveryFailure(error)
      setMessage(failure.message)
      setSettingsAction(failure.settingsAction)
      setIsScanning(false)
    }
  }

  const selectDevice = async (device: NearbyDevice) => {
    await stopScan()
    setProvisioningTransport(transport)
    setProvisioningDevice(device)
    useProvisioningStore.getState().setDeviceName(device.name)
    useProvisioningStore.getState().setConnection('connecting')
    navigate('/devices/connect')
  }

  const openSettings = (open: (() => Promise<void>) | undefined) => {
    if (!open) return
    void open().catch(() => setMessage('无法打开系统设置，请手动完成后返回应用。'))
  }

  return (
    <main className="flex flex-1 flex-col bg-background">
      <header className="flex items-center gap-3 px-4 py-3 border-b border-border">
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回"
          onClick={() => {
            void stopScan()
            navigate('/home?tab=profile')
          }}
        >
          <ChevronLeft size={22} />
        </Button>
        <h1 className="text-[17px] font-semibold">添加设备</h1>
      </header>
      <section className="flex flex-1 flex-col items-center px-6 pt-14 text-center">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary/10 text-primary">
          <Bluetooth size={30} />
        </div>
        <h2 className="mt-5 text-xl font-semibold">查找附近设备</h2>
        <p className="mt-2 max-w-xs text-sm leading-6 text-muted-foreground">
          请靠近需要设置的 Ubuntu 设备，然后开始查找。
        </p>
        <Button className="mt-7 w-full max-w-sm" disabled={isScanning} onClick={startScan}>
          <RefreshCw size={18} /> 开始查找
        </Button>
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
        <div className="mt-6 w-full max-w-sm divide-y divide-border rounded-xl border border-border text-left">
          {devices.map((device) => (
            <button
              type="button"
              key={device.connectionId}
              className="flex w-full items-center justify-between px-4 py-3 text-left active:bg-muted"
              onClick={() => void selectDevice(device)}
            >
              <span className="text-[16px]">{device.name}</span>
              <span className="text-sm text-muted-foreground">{signalLabel(device.rssi)}</span>
            </button>
          ))}
        </div>
      </section>
    </main>
  )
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
