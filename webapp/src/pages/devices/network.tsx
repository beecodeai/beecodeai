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
  const [scanAttempt, setScanAttempt] = useState(0)
  const client = getProvisioningClient()
  const setWifi = useProvisioningStore((state) => state.setWifi)
  const foreground = useProvisioningStore((state) => state.foreground)
  const pendingWifiResult = useProvisioningStore((state) => state.pendingWifiResult)
  const completedScanAttempt = useRef(-1)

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
    if (completedScanAttempt.current === scanAttempt) return
    completedScanAttempt.current = scanAttempt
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
  }, [client, foreground, navigate, scanAttempt, setWifi])

  const retryScan = () => {
    setScanAttempt((value) => value + 1)
  }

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
      setMessage(wifiErrorMessage(error))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="flex flex-1 flex-col bg-background px-5 pt-8">
      <h1 className="text-xl font-semibold">选择网络</h1>
      <p className="mt-2 text-sm text-muted-foreground">{message}</p>
      {!submitting && (
        <Button variant="outline" className="mt-3" onClick={retryScan}>
          重新查找
        </Button>
      )}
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

function wifiErrorMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  if (code === 'control.busy') return '设备正在处理另一项设置，请稍后重试。'
  if (code === 'wifi.authentication_failed') return '网络密码不正确，请重新输入。'
  if (code === 'wifi.not_found') return '未找到该网络，请重新查找后选择。'
  if (code === 'wifi.activation_timeout') return '连接网络超时，请检查网络后重试。'
  if (code === 'wifi.unavailable') return '设备当前无法使用无线网络，请稍后重试。'
  if (code === 'transport.disconnected') return '连接已中断，请重新查找并登录。'
  return '网络连接未完成，请稍后重试。'
}
