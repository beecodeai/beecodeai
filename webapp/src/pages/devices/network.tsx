import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  canStartProvisioningOperation,
  getProvisioningClient,
} from '@/features/provisioning/session'
import { decodeSsidForDisplay } from '@/features/provisioning/ssid'
import { useProvisioningStore } from '@/services/provisioning-store'

interface WifiAccessPoint {
  ssid: Uint8Array
  security: string
  signal_percent: number
}

export function DeviceNetwork() {
  const navigate = useNavigate()
  const [networks, setNetworks] = useState<WifiAccessPoint[]>([])
  const [selectedSsid, setSelectedSsid] = useState<Uint8Array | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [message, setMessage] = useState('正在查找网络…')
  const [submitting, setSubmitting] = useState(false)
  const client = getProvisioningClient()
  const setWifi = useProvisioningStore((state) => state.setWifi)
  const foreground = useProvisioningStore((state) => state.foreground)
  const pendingWifiResult = useProvisioningStore((state) => state.pendingWifiResult)
  const requestedInitialScan = useRef(false)

  useEffect(() => {
    if (!foreground || !pendingWifiResult) return
    useProvisioningStore.getState().setPendingWifiResult(null)
    if (pendingWifiResult === 'connected') navigate('/devices/status')
    else setMessage('网络连接未完成，请检查密码后重试。')
  }, [foreground, navigate, pendingWifiResult])

  useEffect(() => {
    if (!client) {
      navigate('/devices/discover', { replace: true })
      return
    }
    if (!foreground) {
      setMessage('请回到应用后继续设置。')
      return
    }
    if (requestedInitialScan.current) return
    requestedInitialScan.current = true
    void client
      .request('wifi.scan', {})
      .then((result) => {
        setWifi('idle')
        const accessPoints = (result as { access_points?: WifiAccessPoint[] }).access_points ?? []
        setNetworks(accessPoints)
        setMessage(accessPoints.length ? '选择要连接的网络。' : '未找到可用网络，请稍后重试。')
      })
      .catch(() => {
        setWifi('failed')
        setMessage('暂时无法查找网络，请重试。')
      })
    setWifi('scanning')
  }, [client, foreground, navigate, setWifi])

  const connect = async () => {
    if (!client || !selectedSsid || submitting) return
    if (!canStartProvisioningOperation()) {
      setMessage('请回到应用后继续设置。')
      return
    }
    setSubmitting(true)
    setWifi('connecting')
    setMessage('正在连接网络，请稍候。')
    try {
      await client.request(
        'wifi.connect',
        {
          ssid: selectedSsid,
          passphrase,
        },
        50_000,
      )
      setPassphrase('')
      setWifi('connected')
      if (useProvisioningStore.getState().foreground) navigate('/devices/status')
      else useProvisioningStore.getState().setPendingWifiResult('connected')
    } catch (error) {
      setPassphrase('')
      setWifi('failed')
      if (!useProvisioningStore.getState().foreground)
        useProvisioningStore.getState().setPendingWifiResult('failed')
      setMessage(
        error instanceof Error && error.message === 'control.busy'
          ? '设备正在处理另一项设置，请稍后重试。'
          : '网络连接未完成，请检查密码后重试。',
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="flex flex-1 flex-col bg-background px-5 pt-8">
      <h1 className="text-xl font-semibold">选择网络</h1>
      <p className="mt-2 text-sm text-muted-foreground">{message}</p>
      <div className="mt-5 divide-y rounded-xl border">
        {networks.map((network) => (
          <button
            key={`${network.security}:${Array.from(network.ssid).join('-')}`}
            type="button"
            className="w-full px-4 py-3 text-left"
            onClick={() => {
              setSelectedSsid(network.ssid)
            }}
          >
            {decodeSsidForDisplay(network.ssid).label}
          </button>
        ))}
      </div>
      <Input
        className="mt-5"
        type="password"
        placeholder="网络密码（开放网络可留空）"
        value={passphrase}
        onChange={(event) => setPassphrase(event.target.value)}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
      />
      <Button
        className="mt-6 w-full"
        disabled={!selectedSsid || submitting}
        onClick={() => void connect()}
      >
        {submitting ? '正在连接…' : '连接网络'}
      </Button>
    </main>
  )
}
