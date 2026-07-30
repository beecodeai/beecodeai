import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PROVISIONING_ERROR } from '@/features/provisioning/errors'
import {
  canStartProvisioningOperation,
  connectProvisioningWifi,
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
  const [scanAttempt, setScanAttempt] = useState(0)
  const client = getProvisioningClient()
  const setWifi = useProvisioningStore((state) => state.setWifi)
  const foreground = useProvisioningStore((state) => state.foreground)
  const wifi = useProvisioningStore((state) => state.wifi)
  const connection = useProvisioningStore((state) => state.connection)
  const pendingWifiResult = useProvisioningStore((state) => state.pendingWifiResult)
  const completedScanAttempt = useRef(-1)
  const foregroundMessage = useRef('正在查找网络…')

  useEffect(() => {
    if (!foreground) {
      setMessage((current) => {
        foregroundMessage.current = current
        return '请回到应用后继续设置。'
      })
      return
    }
    setMessage((current) =>
      current === '请回到应用后继续设置。' ? foregroundMessage.current : current,
    )
  }, [foreground])

  useEffect(() => {
    if (!foreground || !pendingWifiResult) return
    useProvisioningStore.getState().setPendingWifiResult(null)
    if (pendingWifiResult.status === 'connected') navigate('/devices/status')
    else if (pendingWifiResult.status === 'disconnected')
      navigate('/devices/discover', { replace: true })
    else setMessage(wifiErrorMessage(pendingWifiResult.code))
  }, [foreground, navigate, pendingWifiResult])

  useEffect(() => {
    if (connection !== 'disconnected') return
    setPassphrase('')
    navigate('/devices/discover', { replace: true })
  }, [connection, navigate])

  // NetworkManager has no cancellation contract for wifi.connect.  Returning
  // through Android Back during that request would hide a result whose final
  // device state is unknown, so keep this route visible until it completes.
  useEffect(() => {
    if (wifi !== 'connecting') return
    const keepCurrentRoute = () => window.history.go(1)
    window.addEventListener('popstate', keepCurrentRoute)
    return () => window.removeEventListener('popstate', keepCurrentRoute)
  }, [wifi])

  useEffect(() => {
    if (!client) {
      navigate('/devices/discover', { replace: true })
      return
    }
    if (!foreground) return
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
      .catch((error) => {
        setWifi('failed')
        setMessage(wifiErrorMessage(error))
      })
    setWifi('scanning')
  }, [client, foreground, navigate, scanAttempt, setWifi])

  const retryScan = () => {
    setScanAttempt((value) => value + 1)
  }

  const connect = async () => {
    if (!client || !selectedSsid || wifi === 'connecting') return
    if (!canStartProvisioningOperation()) {
      setMessage('请回到应用后继续设置。')
      return
    }
    setMessage('正在连接网络，请稍候。')
    const submittedPassphrase = passphrase
    setPassphrase('')
    connectProvisioningWifi(selectedSsid, submittedPassphrase)
  }

  return (
    <main className="flex flex-1 flex-col bg-background px-5 pt-8">
      <h1 className="text-xl font-semibold">选择网络</h1>
      <p className="mt-2 text-sm text-muted-foreground">{message}</p>
      {wifi !== 'connecting' && (
        <Button
          variant="outline"
          className="mt-3"
          disabled={wifi === 'scanning'}
          onClick={retryScan}
        >
          重新查找
        </Button>
      )}
      <div className="mt-5 divide-y rounded-xl border">
        {networks.map((network) => (
          <button
            key={`${network.security}:${Array.from(network.ssid).join('-')}`}
            type="button"
            disabled={wifi === 'scanning'}
            aria-pressed={selectedSsid === network.ssid}
            className={`w-full px-4 py-3 text-left ${
              selectedSsid === network.ssid ? 'bg-muted' : ''
            }`}
            onClick={() => {
              setSelectedSsid(network.ssid)
            }}
          >
            <span>{decodeSsidForDisplay(network.ssid).label}</span>
            <span className="ml-2 text-sm text-muted-foreground">
              {network.security} · 信号 {network.signal_percent}%
            </span>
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
        disabled={!selectedSsid || wifi === 'connecting' || wifi === 'scanning'}
        onClick={() => void connect()}
      >
        {wifi === 'connecting' ? '正在连接…' : '连接网络'}
      </Button>
    </main>
  )
}

export function wifiErrorMessage(error: unknown): string {
  const code = typeof error === 'string' ? error : error instanceof Error ? error.message : ''
  if (code === PROVISIONING_ERROR.controlBusy) return '设备正在处理另一项设置，请稍后重试。'
  if (code === PROVISIONING_ERROR.authRequired) return '登录已失效，请重新查找并登录。'
  if (code === PROVISIONING_ERROR.wifiAuthenticationFailed) return '网络密码不正确，请重新输入。'
  if (code === PROVISIONING_ERROR.wifiNotFound) return '未找到该网络，请重新查找后选择。'
  if (code === PROVISIONING_ERROR.wifiActivationFailed)
    return '设备无法连接此网络，请检查网络和密码后重试。'
  if (code === PROVISIONING_ERROR.wifiActivationTimeout) return '连接网络超时，请检查网络后重试。'
  if (code === PROVISIONING_ERROR.wifiUnavailable) return '设备当前无法使用无线网络，请稍后重试。'
  if (code === PROVISIONING_ERROR.wifiNoDefaultRoute)
    return '设备尚未获得网络连接，请检查现场网络后重试。'
  if (code === PROVISIONING_ERROR.networkManagerRestarted)
    return '设备正在恢复无线网络服务，请稍后重试。'
  if (code === PROVISIONING_ERROR.transportDisconnected) return '连接已中断，请重新查找并登录。'
  if (code === PROVISIONING_ERROR.transportTimeout) return '连接未确认完成，请重新查找并登录。'
  if (code === PROVISIONING_ERROR.systemInternal) return '设备暂时无法完成设置，请稍后重试。'
  return '网络连接未完成，请稍后重试。'
}
