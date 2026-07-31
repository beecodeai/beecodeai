import { AlertCircle, Check, ChevronDown, RefreshCw, Wifi } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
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
import { PasswordInput } from '@/components/ui/password-input'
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

function ssidEquals(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength && left.every((value, index) => value === right[index])
  )
}

export function DeviceNetwork() {
  const navigate = useNavigate()
  const [networks, setNetworks] = useState<WifiAccessPoint[]>([])
  const [selectedSsid, setSelectedSsid] = useState<Uint8Array | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [message, setMessage] = useState('正在查找网络…')
  const [messageIsError, setMessageIsError] = useState(false)
  const [networkSheetOpen, setNetworkSheetOpen] = useState(false)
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
      setMessageIsError(false)
      return
    }
    setMessage((current) =>
      current === '请回到应用后继续设置。' ? foregroundMessage.current : current,
    )
  }, [foreground])

  useEffect(() => {
    if (!foreground || !pendingWifiResult) return
    useProvisioningStore.getState().setPendingWifiResult(null)
    if (pendingWifiResult.status === 'connected') {
      useProvisioningStore.getState().setMessage('Wi-Fi 已连接')
      navigate('/devices/setup')
    } else if (pendingWifiResult.status === 'disconnected')
      navigate('/devices/discover', { replace: true })
    else {
      setMessage(wifiErrorMessage(pendingWifiResult.code))
      setMessageIsError(true)
    }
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
        setSelectedSsid((current) => {
          if (!current) return null
          return (
            accessPoints.find((accessPoint) => ssidEquals(accessPoint.ssid, current))?.ssid ?? null
          )
        })
        setMessageIsError(false)
        setMessage(accessPoints.length ? '选择要连接的网络。' : '未找到可用网络，请稍后重试。')
      })
      .catch((error) => {
        setWifi('failed')
        setMessage(wifiErrorMessage(error))
        setMessageIsError(true)
      })
    setWifi('scanning')
  }, [client, foreground, navigate, scanAttempt, setWifi])

  const retryScan = () => {
    setMessageIsError(false)
    setMessage('正在重新搜索网络…')
    setScanAttempt((value) => value + 1)
  }

  const connect = async () => {
    if (!client || !selectedNetwork || wifi === 'connecting') return
    if (!canStartProvisioningOperation()) {
      setMessage('请回到应用后继续设置。')
      return
    }
    setMessage('正在连接网络，请稍候。')
    setMessageIsError(false)
    const submittedPassphrase = passphrase
    setPassphrase('')
    connectProvisioningWifi(selectedNetwork.ssid, submittedPassphrase)
  }

  const selectedNetwork = selectedSsid
    ? (networks.find((network) => ssidEquals(network.ssid, selectedSsid)) ?? null)
    : null

  return (
    <main className="flex flex-1 flex-col bg-background">
      <ProvisioningHeader
        title="配置 Wi-Fi"
        backDisabled={wifi === 'connecting'}
        onBack={() => navigate('/devices/setup')}
      />
      <div className="flex-1 overflow-y-auto px-5 pb-8 pt-6">
        {messageIsError ? (
          <div
            role="alert"
            className="mt-4 flex items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <AlertCircle aria-hidden="true" className="mt-0.5 shrink-0" size={18} />
            <p className="leading-5">{message}</p>
          </div>
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">{message}</p>
        )}
        <button
          type="button"
          aria-label={
            selectedNetwork
              ? `已选择 ${decodeSsidForDisplay(selectedNetwork.ssid).label}`
              : '选择 Wi-Fi 网络'
          }
          disabled={wifi === 'scanning' || wifi === 'connecting'}
          className="mt-5 flex min-h-16 w-full items-center gap-3 rounded-xl border border-input bg-background px-4 py-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          onClick={() => setNetworkSheetOpen(true)}
        >
          <Wifi aria-hidden="true" className="shrink-0 text-primary" size={21} />
          <span className="min-w-0 flex-1">
            <span className="block text-xs text-muted-foreground">Wi-Fi 网络</span>
            <span className="mt-0.5 block break-words font-medium">
              {selectedNetwork
                ? decodeSsidForDisplay(selectedNetwork.ssid).label
                : '选择 Wi-Fi 网络'}
            </span>
            {selectedNetwork && (
              <span className="mt-0.5 block text-sm text-muted-foreground">
                {wifiSecurityLabel(selectedNetwork.security)} · 信号{' '}
                {selectedNetwork.signal_percent}%
              </span>
            )}
          </span>
          <ChevronDown aria-hidden="true" className="shrink-0 text-muted-foreground" size={20} />
        </button>
        <PasswordInput
          id="wifi-passphrase"
          className="mt-5"
          label="网络密码"
          placeholder="网络密码（开放网络可留空）"
          value={passphrase}
          onChange={setPassphrase}
          disabled={wifi === 'connecting'}
        />
        <Button
          className="mt-6 w-full"
          disabled={!selectedNetwork || wifi === 'connecting' || wifi === 'scanning'}
          onClick={() => void connect()}
        >
          {wifi === 'connecting' ? '正在连接…' : '连接网络'}
        </Button>
      </div>
      <Drawer open={networkSheetOpen} onOpenChange={setNetworkSheetOpen}>
        <DrawerContent className="max-h-[78vh]">
          <DrawerHeader className="text-center">
            <DrawerTitle>选择 Wi-Fi 网络</DrawerTitle>
            <DrawerDescription className="mt-2">
              {wifi === 'scanning' ? '正在搜索附近网络…' : '选择一个附近的网络'}
            </DrawerDescription>
            <Button
              variant="outline"
              className="mt-4 w-full gap-2"
              disabled={wifi === 'scanning' || wifi === 'connecting'}
              onClick={retryScan}
            >
              <RefreshCw
                aria-hidden="true"
                className={wifi === 'scanning' ? 'animate-spin' : undefined}
                size={14}
              />
              重新搜索网络
            </Button>
          </DrawerHeader>
          <div className="mt-3 flex-1 overflow-y-auto border-t border-border pb-4">
            {networks.length === 0 && (
              <div className="px-6 py-10 text-center text-sm text-muted-foreground">
                {wifi === 'scanning' ? '正在搜索附近网络…' : '暂未找到网络，请重新搜索。'}
              </div>
            )}
            {networks.map((network) => {
              const ssidLabel = decodeSsidForDisplay(network.ssid).label
              const securityLabel = wifiSecurityLabel(network.security)
              const selected = selectedSsid ? ssidEquals(selectedSsid, network.ssid) : false
              return (
                <button
                  key={`${network.security}:${Array.from(network.ssid).join('-')}`}
                  type="button"
                  aria-label={`${ssidLabel}，${securityLabel}，信号 ${network.signal_percent}%`}
                  aria-pressed={selected}
                  className="flex w-full items-center gap-3 border-b border-border px-5 py-4 text-left active:bg-muted"
                  onClick={() => {
                    setSelectedSsid(network.ssid)
                    setNetworkSheetOpen(false)
                  }}
                >
                  <Wifi aria-hidden="true" className="shrink-0 text-muted-foreground" size={20} />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words font-medium">{ssidLabel}</span>
                    <span className="mt-1 block text-sm text-muted-foreground">
                      {securityLabel} · 信号 {network.signal_percent}%
                    </span>
                  </span>
                  {selected && (
                    <Check aria-hidden="true" className="shrink-0 text-primary" size={20} />
                  )}
                </button>
              )
            })}
          </div>
        </DrawerContent>
      </Drawer>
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

export function wifiSecurityLabel(value: string): string {
  const normalized = value.trim().toLowerCase()
  const labels: Record<string, string> = {
    open: '开放网络',
    none: '开放网络',
    owe: '增强型开放网络',
    wep: 'WEP',
    wpa_personal: 'WPA 个人',
    wpa1_personal: 'WPA 个人',
    wpa2_personal: 'WPA2 个人',
    wpa3_personal: 'WPA3 个人',
    wpa_enterprise: 'WPA 企业级',
    wpa1_enterprise: 'WPA 企业级',
    wpa2_enterprise: 'WPA2 企业级',
    wpa3_enterprise: 'WPA3 企业级',
    wpa3_enterprise_suite_b: 'WPA3 企业级 Suite-B',
    wpa3_enterprise_suite_b_192: 'WPA3 企业级 Suite-B',
  }
  return labels[normalized] ?? (value.replace(/[_-]+/g, ' ').trim() || '安全类型未知')
}
