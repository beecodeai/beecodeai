import { Bluetooth, ChevronLeft, RefreshCw } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { CapacitorBleTransport } from '@/features/provisioning/ble/capacitor-transport'
import type { NearbyDevice } from '@/features/provisioning/ble/transport'

/** Discovery shell. Transport wiring is intentionally kept outside existing daemon state. */
export function DeviceDiscover() {
  const navigate = useNavigate()
  const transport = useMemo(() => new CapacitorBleTransport(), [])
  const [devices, setDevices] = useState<NearbyDevice[]>([])
  const [isScanning, setIsScanning] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  const startScan = async () => {
    setMessage(null)
    setDevices([])
    try {
      await transport.initialize()
      if (!(await transport.isEnabled())) {
        setMessage('请先打开蓝牙以查找附近设备。')
        return
      }
      setIsScanning(true)
      await transport.scan((device) => {
        setDevices((current) => {
          const index = current.findIndex((item) => item.connectionId === device.connectionId)
          if (index < 0) return [...current, device]
          return current.map((item, itemIndex) => (itemIndex === index ? device : item))
        })
      })
    } catch {
      setMessage('暂时无法查找设备，请检查附近设备权限后重试。')
      setIsScanning(false)
    }
  }

  const selectDevice = async (device: NearbyDevice) => {
    await transport.stopScan().catch(() => undefined)
    navigate('/devices/connect', { state: { device } })
  }

  return (
    <main className="flex flex-1 flex-col bg-background">
      <header className="flex items-center gap-3 px-4 py-3 border-b border-border">
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回"
          onClick={() => navigate('/home?tab=profile')}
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

function signalLabel(rssi: number | null): string {
  if (rssi === null) return '信号未知'
  if (rssi >= -60) return '信号强'
  if (rssi >= -75) return '信号中'
  return '信号弱'
}
