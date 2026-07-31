import {
  AlertCircle,
  Check,
  ChevronRight,
  Copy,
  KeyRound,
  MonitorCog,
  RefreshCw,
  Wifi,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { ProvisioningDeviceSummary } from '@/components/provisioning-device-summary'
import { ProvisioningHeader } from '@/components/provisioning-header'
import { Button } from '@/components/ui/button'
import { PasswordInput } from '@/components/ui/password-input'
import {
  canStartProvisioningOperation,
  clearProvisioningClient,
  getProvisioningClient,
} from '@/features/provisioning/session'
import { decodeSsidForDisplay } from '@/features/provisioning/ssid'
import { useClipboard } from '@/hooks/use-clipboard'
import { useProvisioningStore } from '@/services/provisioning-store'

export function DeviceStatus() {
  const navigate = useNavigate()
  const storeMessage = useProvisioningStore((state) => state.message)
  const [feedbackMessage] = useState(storeMessage)
  const [status, setStatus] = useState<Record<string, unknown> | null>(null)
  const [statusPending, setStatusPending] = useState(false)
  const [statusError, setStatusError] = useState(false)
  const [statusAttempt, setStatusAttempt] = useState(0)
  const completedStatusAttempt = useRef(-1)
  const client = getProvisioningClient()
  const foreground = useProvisioningStore((state) => state.foreground)
  const connection = useProvisioningStore((state) => state.connection)
  const deviceInfo = useProvisioningStore((state) => state.deviceInfo)

  useEffect(() => {
    if (feedbackMessage) useProvisioningStore.getState().setMessage(null)
  }, [feedbackMessage])

  useEffect(() => {
    if (connection !== 'disconnected') return
    void clearProvisioningClient()
    navigate('/devices/discover', { replace: true })
  }, [connection, navigate])

  useEffect(() => {
    if (!client) {
      navigate('/devices/discover', { replace: true })
      return
    }
    if (!foreground || !canStartProvisioningOperation()) return
    if (completedStatusAttempt.current === statusAttempt) return
    completedStatusAttempt.current = statusAttempt
    setStatusPending(true)
    setStatusError(false)
    void client
      .request('device.status', {})
      .then((result) => {
        setStatus(result as Record<string, unknown>)
        setStatusError(false)
      })
      .catch((error) => {
        if (error instanceof Error && error.message === 'transport.disconnected') {
          void clearProvisioningClient()
          navigate('/devices/discover', { replace: true })
          return
        }
        setStatusError(true)
      })
      .finally(() => setStatusPending(false))
  }, [client, foreground, navigate, statusAttempt])

  const connectedWifi = wifiName(status?.wifi)

  return (
    <main className="flex flex-1 flex-col bg-background">
      <ProvisioningHeader
        title="设备设置"
        backDisabled={statusPending}
        onBack={() => {
          void clearProvisioningClient()
          navigate('/devices/discover')
        }}
      />
      <div className="flex-1 overflow-y-auto px-5 pb-8 pt-6">
        {feedbackMessage && (
          <div
            role="status"
            className="mb-4 flex items-start gap-3 rounded-xl border border-primary/25 bg-primary/10 px-4 py-3 text-sm text-foreground"
          >
            <Check aria-hidden="true" className="mt-0.5 shrink-0 text-primary" size={18} />
            <p className="leading-5">{feedbackMessage}</p>
          </div>
        )}
        <section className="rounded-2xl border border-border bg-muted/25 p-4">
          <ProvisioningDeviceSummary
            deviceInfo={deviceInfo}
            fallbackHostname={String(status?.hostname ?? 'Ubuntu 设备')}
          />
          <div className="mt-4 flex items-center gap-3 rounded-xl border border-border bg-background px-3.5 py-3">
            <span className="rounded-lg bg-primary/10 p-2 text-primary">
              {statusPending || status === null ? (
                <RefreshCw aria-hidden="true" className="animate-spin" size={18} />
              ) : (
                <Wifi aria-hidden="true" size={18} />
              )}
            </span>
            <div className="min-w-0">
              <p className="text-sm font-semibold">
                {statusPending || status === null
                  ? '正在读取 Wi-Fi 状态…'
                  : connectedWifi
                    ? 'Wi-Fi 已连接'
                    : '尚未连接 Wi-Fi'}
              </p>
              {connectedWifi && (
                <p className="mt-0.5 truncate text-sm text-muted-foreground">{connectedWifi}</p>
              )}
            </div>
          </div>
        </section>

        {statusError && (
          <div
            role="alert"
            className="mt-4 flex items-center gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <AlertCircle aria-hidden="true" className="shrink-0" size={18} />
            <p className="min-w-0 flex-1 leading-5">暂时无法获取设备状态，请重试。</p>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 text-destructive"
              onClick={() => setStatusAttempt((value) => value + 1)}
            >
              重试
            </Button>
          </div>
        )}

        <div className="mt-6 space-y-3">
          <SetupAction
            icon={<Wifi aria-hidden="true" size={20} />}
            title="配置 Wi-Fi"
            description="选择网络并连接设备"
            disabled={statusPending}
            onClick={() => navigate('/devices/network')}
          />
          <SetupAction
            icon={<MonitorCog aria-hidden="true" size={20} />}
            title="设备信息"
            description="查看完整硬件和系统信息"
            disabled={statusPending}
            onClick={() => navigate('/devices/system-info')}
          />
          <SetupAction
            icon={<KeyRound aria-hidden="true" size={20} />}
            title="安全设置"
            description="修改 Ubuntu 登录密码"
            disabled={statusPending}
            onClick={() => navigate('/devices/security')}
          />
        </div>

        <Button
          className="mt-8 w-full"
          disabled={statusPending}
          onClick={() => {
            void clearProvisioningClient()
            navigate('/home?tab=profile')
          }}
        >
          完成
        </Button>
      </div>
    </main>
  )
}

function SetupAction({
  icon,
  title,
  description,
  disabled,
  onClick,
}: {
  icon: React.ReactNode
  title: string
  description: string
  disabled: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="flex w-full items-center gap-3 rounded-xl border border-border bg-background px-4 py-4 text-left disabled:opacity-50"
      disabled={disabled}
      onClick={onClick}
    >
      <span className="rounded-lg bg-primary/10 p-2 text-primary">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block font-semibold">{title}</span>
        <span className="mt-1 block text-sm text-muted-foreground">{description}</span>
      </span>
      <ChevronRight aria-hidden="true" className="text-muted-foreground" size={20} />
    </button>
  )
}

export function DeviceSystemInfo() {
  const navigate = useNavigate()
  const [systemInfo, setSystemInfo] = useState<Record<string, unknown> | null>(null)
  const [pending, setPending] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const client = getProvisioningClient()
  const foreground = useProvisioningStore((state) => state.foreground)
  const connection = useProvisioningStore((state) => state.connection)
  const deviceInfo = useProvisioningStore((state) => state.deviceInfo)
  const { copy, copied } = useClipboard()

  useEffect(() => {
    if (connection !== 'disconnected') return
    void clearProvisioningClient()
    navigate('/devices/discover', { replace: true })
  }, [connection, navigate])

  useEffect(() => {
    if (!client) navigate('/devices/discover', { replace: true })
  }, [client, navigate])

  const fetchSystemInfo = async () => {
    if (!client || pending || !foreground || !canStartProvisioningOperation()) return
    setPending(true)
    setErrorMessage(null)
    try {
      const result = await client.request('device.system_info', {})
      if (!result || typeof result !== 'object' || result instanceof Uint8Array) {
        throw new Error('protocol.invalid_frame')
      }
      setSystemInfo(result as Record<string, unknown>)
    } catch (error) {
      if (error instanceof Error && error.message === 'transport.disconnected') {
        void clearProvisioningClient()
        navigate('/devices/discover', { replace: true })
        return
      }
      setErrorMessage('暂时无法获取完整设备信息，请重试。')
    } finally {
      setPending(false)
    }
  }

  return (
    <main className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <ProvisioningHeader
        title="设备信息"
        backDisabled={pending}
        onBack={() => navigate('/devices/setup')}
      />
      <div className="min-h-0 flex-1 touch-pan-y overflow-y-auto overscroll-contain px-5 pb-8 pt-6">
        <section className="rounded-2xl border border-border bg-muted/25 p-4">
          <ProvisioningDeviceSummary deviceInfo={deviceInfo} />
        </section>

        <Button
          variant="outline"
          className="mt-5 w-full gap-2"
          disabled={pending || !foreground}
          onClick={() => void fetchSystemInfo()}
        >
          {pending ? (
            <RefreshCw aria-hidden="true" className="animate-spin" size={16} />
          ) : (
            <MonitorCog aria-hidden="true" size={16} />
          )}
          {systemInfo ? '刷新完整设备信息' : '获取完整设备信息'}
        </Button>

        {errorMessage && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <AlertCircle aria-hidden="true" className="mt-0.5 shrink-0" size={17} />
            <span>{errorMessage}</span>
          </div>
        )}
        {systemInfo && (
          <>
            <Button
              variant="outline"
              className="mt-4 w-full gap-2"
              onClick={() => void copy(serializeSystemInfo(systemInfo))}
            >
              {copied ? (
                <Check aria-hidden="true" size={16} />
              ) : (
                <Copy aria-hidden="true" size={16} />
              )}
              {copied ? '已复制' : '复制原始 JSON'}
            </Button>
            <SystemInfoDetails value={systemInfo} />
          </>
        )}
      </div>
    </main>
  )
}

export function DeviceSecurity() {
  const navigate = useNavigate()
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const client = getProvisioningClient()
  const foreground = useProvisioningStore((state) => state.foreground)
  const connection = useProvisioningStore((state) => state.connection)

  useEffect(() => {
    if (connection !== 'disconnected') return
    void clearProvisioningClient()
    navigate('/devices/discover', { replace: true })
  }, [connection, navigate])

  useEffect(() => {
    if (!client) navigate('/devices/discover', { replace: true })
  }, [client, navigate])

  const clearPasswords = () => {
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
  }

  const changePassword = async () => {
    if (!client || pending) return
    if (!currentPassword || !newPassword) {
      setErrorMessage('请填写当前密码和新密码。')
      return
    }
    if (newPassword !== confirmPassword) {
      setErrorMessage('两次输入的新密码不一致。')
      return
    }
    if (!foreground || !canStartProvisioningOperation()) {
      setErrorMessage('请回到应用后继续设置。')
      return
    }
    setPending(true)
    setErrorMessage(null)
    try {
      await client.request('auth.change_password', {
        current_password: currentPassword,
        new_password: newPassword,
      })
      clearPasswords()
      navigate('/devices/connect', { state: { passwordChanged: true } })
    } catch (error) {
      clearPasswords()
      const code = error instanceof Error ? error.message : ''
      setErrorMessage(
        code === 'auth.failed'
          ? '当前密码不正确。'
          : code === 'auth.password_rejected'
            ? '设备未接受新密码，请更换后重试。'
            : code === 'auth.required'
              ? '登录已失效，请重新登录后再修改。'
              : '密码修改未完成，请重试。',
      )
    } finally {
      setPending(false)
    }
  }

  return (
    <main className="flex flex-1 flex-col bg-background">
      <ProvisioningHeader
        title="安全设置"
        backDisabled={pending}
        onBack={() => navigate('/devices/setup')}
      />
      <div className="flex-1 overflow-y-auto px-5 pb-8 pt-6">
        <div className="rounded-2xl border border-border bg-muted/25 p-4">
          <div className="flex items-start gap-3">
            <span className="rounded-xl bg-primary/10 p-2.5 text-primary">
              <KeyRound aria-hidden="true" size={21} />
            </span>
            <div>
              <h2 className="font-semibold">修改 Ubuntu 登录密码</h2>
              <p className="mt-1 text-sm leading-5 text-muted-foreground">
                修改成功后认证会失效，需要使用新密码重新登录。
              </p>
            </div>
          </div>
        </div>

        <PasswordInput
          id="current-password"
          className="mt-6"
          label="当前密码"
          value={currentPassword}
          onChange={(value) => {
            setCurrentPassword(value)
            setErrorMessage(null)
          }}
          disabled={pending}
        />
        <PasswordInput
          id="new-password"
          className="mt-5"
          label="新密码"
          value={newPassword}
          onChange={(value) => {
            setNewPassword(value)
            setErrorMessage(null)
          }}
          disabled={pending}
        />
        <PasswordInput
          id="confirm-password"
          className="mt-5"
          label="确认新密码"
          value={confirmPassword}
          onChange={(value) => {
            setConfirmPassword(value)
            setErrorMessage(null)
          }}
          error={errorMessage ?? undefined}
          disabled={pending}
        />

        <Button
          className="mt-7 w-full"
          disabled={pending || !foreground}
          onClick={() => void changePassword()}
        >
          {pending ? '正在修改…' : '确认修改'}
        </Button>
      </div>
    </main>
  )
}

function SystemInfoDetails({ value }: { value: Record<string, unknown> }) {
  return (
    <div className="mt-4 space-y-3">
      {Object.entries(value).map(([key, entry]) => (
        <section key={key} className="overflow-hidden rounded-xl border border-border">
          <h3 className="bg-muted/50 px-4 py-2.5 text-sm font-semibold">{fieldLabel(key)}</h3>
          <dl className="divide-y divide-border">
            {flattenInfo(entry, key).map((row) => (
              <div
                className="grid grid-cols-[minmax(6rem,0.8fr)_minmax(0,1.2fr)] gap-3 px-4 py-2.5"
                key={row.path}
              >
                <dt className="break-words text-sm text-muted-foreground">{row.label}</dt>
                <dd className="break-all text-right text-sm">{row.value}</dd>
              </div>
            ))}
          </dl>
        </section>
      ))}
    </div>
  )
}

function flattenInfo(
  value: unknown,
  path: string,
): Array<{ path: string; label: string; value: string }> {
  if (value instanceof Uint8Array) {
    return [
      { path, label: fieldLabel(path.split('.').at(-1) ?? path), value: byteValue(path, value) },
    ]
  }
  if (Array.isArray(value)) {
    if (value.length === 0)
      return [{ path, label: fieldLabel(path.split('.').at(-1) ?? path), value: '—' }]
    return value.flatMap((item, index) =>
      isRecord(item)
        ? flattenInfo(item, `${path}.${index + 1}`)
        : [
            {
              path: `${path}.${index}`,
              label: `${fieldLabel(path.split('.').at(-1) ?? path)} ${index + 1}`,
              value: formatInfoValue(path, item),
            },
          ],
    )
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
    if (entries.length === 0)
      return [{ path, label: fieldLabel(path.split('.').at(-1) ?? path), value: '—' }]
    return entries.flatMap(([key, entry]) => flattenInfo(entry, `${path}.${key}`))
  }
  return [
    {
      path,
      label: fieldLabel(path.split('.').at(-1) ?? path),
      value: formatInfoValue(path, value),
    },
  ]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  )
}

function byteValue(path: string, value: Uint8Array): string {
  if (path.endsWith('.ssid')) return decodeSsidForDisplay(value).label
  return `${value.byteLength} 字节`
}

function formatInfoValue(path: string, value: unknown): string {
  if (value == null) return '—'
  if (typeof value === 'boolean') return value ? '是' : '否'
  if (typeof value === 'bigint') {
    if (path.endsWith('_bytes_per_second')) return `${formatBytes(value)}/秒`
    if (path.endsWith('_bytes')) return formatBytes(value)
    if (path.endsWith('_percent')) return `${value}%`
    if (path.endsWith('uptime_seconds')) return uptime(value)
    return value.toString()
  }
  if (typeof value === 'number') {
    if (path.endsWith('_bytes_per_second')) return `${formatBytes(value)}/秒`
    if (path.endsWith('_bytes')) return formatBytes(value)
    if (path.endsWith('_percent')) return `${value}%`
    if (path.endsWith('uptime_seconds')) return uptime(value)
    return String(value)
  }
  return String(value)
}

function formatBytes(value: number | bigint): string {
  if (typeof value === 'bigint') return formatBigIntBytes(value)
  if (!Number.isFinite(value) || value < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let amount = value
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit += 1
  }
  const digits = amount >= 10 || Number.isInteger(amount) ? 0 : 1
  return `${amount.toFixed(digits)} ${units[unit]}`
}

function formatBigIntBytes(value: bigint): string {
  if (value < 0n) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let divisor = 1n
  let unit = 0
  while (value >= divisor * 1024n && unit < units.length - 1) {
    divisor *= 1024n
    unit += 1
  }
  const whole = value / divisor
  const remainder = value % divisor
  if (whole >= 10n || remainder === 0n) return `${whole} ${units[unit]}`
  const tenths = (remainder * 10n + divisor / 2n) / divisor
  if (tenths === 10n) return `${whole + 1n} ${units[unit]}`
  return `${whole}.${tenths} ${units[unit]}`
}

function fieldLabel(key: string): string {
  const labels: Record<string, string> = {
    schema_version: '信息格式版本',
    device: '设备',
    system: '系统',
    cpu: '处理器',
    memory: '内存',
    storage: '存储',
    gpu: '显卡',
    network: '网络',
    bluetooth: '蓝牙',
    access: '远程访问',
    sample: '采样',
    hostname: '主机名',
    vendor: '厂商',
    model: '型号',
    version: '版本',
    bios_vendor: 'BIOS 厂商',
    bios_version: 'BIOS 版本',
    bios_date: 'BIOS 日期',
    os_name: '操作系统',
    os_version: '系统版本',
    image_version: '镜像版本',
    kernel: '内核版本',
    architecture: '架构',
    uptime_seconds: '运行时间',
    boot_mode: '启动模式',
    secure_boot: '安全启动',
    logical_cores: '逻辑核心数',
    usage_percent: '使用率',
    load_1m: '1 分钟负载',
    total_bytes: '总容量',
    used_bytes: '已使用',
    read_bytes_per_second: '读取速度',
    write_bytes_per_second: '写入速度',
    receive_bytes_per_second: '接收速度',
    transmit_bytes_per_second: '发送速度',
    primary: '主要连接',
    wifi: '无线网卡',
    ethernet: '有线网卡',
    type: '类型',
    state: '状态',
    ssid: 'Wi-Fi 名称',
    ip_address: 'IP 地址',
    has_default_route: '默认路由',
    driver: '驱动',
    driver_version: '驱动版本',
    hardware_revision: '硬件版本',
    interface: '接口',
    powered: '已开启',
    bluez_version: 'BlueZ 版本',
    usb_id: 'USB ID',
    ssh: 'SSH',
    window_milliseconds: '采样时长（毫秒）',
  }
  return labels[key] ?? key.replaceAll('_', ' ')
}

function wifiName(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const ssid = (value as { ssid?: unknown }).ssid
  return ssid instanceof Uint8Array ? decodeSsidForDisplay(ssid).label : null
}

function serializeSystemInfo(value: Record<string, unknown>): string {
  return JSON.stringify(
    value,
    (_key, entry) => {
      if (typeof entry === 'bigint') return entry.toString()
      if (entry instanceof Uint8Array) return Array.from(entry)
      return entry
    },
    2,
  )
}

function uptime(value: number | bigint): string {
  if (typeof value === 'bigint') {
    if (value < 0n) return '—'
    const days = value / 86_400n
    const hours = (value % 86_400n) / 3600n
    const minutes = (value % 3600n) / 60n
    if (days) return `${days} 天 ${hours} 小时`
    return hours ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`
  }
  if (!Number.isFinite(value) || value < 0) return '—'
  const days = Math.floor(value / 86_400)
  const hours = Math.floor((value % 86_400) / 3600)
  const minutes = Math.floor((value % 3600) / 60)
  if (days) return `${days} 天 ${hours} 小时`
  return hours ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`
}
