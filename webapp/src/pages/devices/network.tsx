import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { getProvisioningClient } from '@/features/provisioning/session'
import { decodeSsidForDisplay, encodeHiddenSsid } from '@/features/provisioning/ssid'
import { useProvisioningStore } from '@/services/provisioning-store'

interface WifiAccessPoint {
  ssid: Uint8Array
  security: string
  signal_percent: number
}

export function DeviceNetwork() {
  const navigate = useNavigate()
  const [networks, setNetworks] = useState<WifiAccessPoint[]>([])
  const [ssid, setSsid] = useState('')
  const [selectedSsid, setSelectedSsid] = useState<Uint8Array | null>(null)
  const [security, setSecurity] = useState('wpa2_personal')
  const [passphrase, setPassphrase] = useState('')
  const [message, setMessage] = useState('正在查找网络…')
  const [submitting, setSubmitting] = useState(false)
  const client = getProvisioningClient()
  const setWifi = useProvisioningStore((state) => state.setWifi)

  useEffect(() => {
    if (!client) {
      navigate('/devices/discover', { replace: true })
      return
    }
    void client
      .request('wifi.scan', {})
      .then((result) => {
        setWifi('idle')
        const accessPoints = (result as { access_points?: WifiAccessPoint[] }).access_points ?? []
        setNetworks(accessPoints)
        setMessage(accessPoints.length ? '选择要连接的网络。' : '未找到网络，可手动添加隐藏网络。')
      })
      .catch(() => {
        setWifi('failed')
        setMessage('暂时无法查找网络，请重试。')
      })
    setWifi('scanning')
  }, [client, navigate, setWifi])

  const connect = async () => {
    if (!client || !ssid || submitting) return
    setSubmitting(true)
    setWifi('connecting')
    setMessage('正在连接网络，请稍候。')
    try {
      const ssidBytes = selectedSsid ?? encodeHiddenSsid(ssid)
      await client.request(
        'wifi.connect',
        {
          ssid: ssidBytes,
          security,
          passphrase,
          is_hidden: selectedSsid === null,
          priority: 50,
        },
        50_000,
      )
      setPassphrase('')
      setWifi('connected')
      navigate('/devices/status')
    } catch (error) {
      setPassphrase('')
      setWifi('failed')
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
              setSecurity(network.security)
              setSsid(decodeSsidForDisplay(network.ssid).label)
            }}
          >
            {decodeSsidForDisplay(network.ssid).label}
          </button>
        ))}
      </div>
      <Input
        className="mt-5"
        placeholder="网络名称"
        value={ssid}
        onChange={(event) => {
          setSelectedSsid(null)
          setSecurity('wpa2_personal')
          setSsid(event.target.value)
        }}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
      />
      <Input
        className="mt-3"
        type="password"
        placeholder="网络密码"
        value={passphrase}
        onChange={(event) => setPassphrase(event.target.value)}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
      />
      <Button className="mt-6 w-full" disabled={!ssid || submitting} onClick={() => void connect()}>
        {submitting ? '正在连接…' : '连接网络'}
      </Button>
    </main>
  )
}
