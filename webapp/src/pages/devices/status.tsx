import { AlertCircle, KeyRound, MonitorCog, RefreshCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import { PasswordInput } from '@/components/ui/password-input'
import {
  canStartProvisioningOperation,
  clearProvisioningClient,
  getProvisioningClient,
} from '@/features/provisioning/session'
import { decodeSsidForDisplay } from '@/features/provisioning/ssid'
import { useProvisioningStore } from '@/services/provisioning-store'

export function DeviceStatus() {
  const navigate = useNavigate()
  const [status, setStatus] = useState<Record<string, unknown> | null>(null)
  const [message, setMessage] = useState('正在获取设备状态…')
  const [attempt, setAttempt] = useState(0)
  const [statusPending, setStatusPending] = useState(false)
  const [systemInfo, setSystemInfo] = useState<Record<string, unknown> | null>(null)
  const [systemInfoPending, setSystemInfoPending] = useState(false)
  const [systemInfoError, setSystemInfoError] = useState<string | null>(null)
  const [passwordSheetOpen, setPasswordSheetOpen] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [passwordChanging, setPasswordChanging] = useState(false)
  const completedAttempt = useRef(-1)
  const client = getProvisioningClient()
  const foreground = useProvisioningStore((state) => state.foreground)
  const connection = useProvisioningStore((state) => state.connection)
  const operationPending = statusPending || systemInfoPending || passwordChanging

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
    if (completedAttempt.current === attempt) return
    completedAttempt.current = attempt
    setStatusPending(true)
    void client
      .request('device.status', {})
      .then((result) => {
        setStatus(result as Record<string, unknown>)
        setMessage('')
      })
      .catch((error) => {
        if (error instanceof Error && error.message === 'transport.disconnected') {
          void clearProvisioningClient()
          navigate('/devices/discover', { replace: true })
          return
        }
        setMessage('暂时无法获取设备状态，请重试。')
      })
      .finally(() => setStatusPending(false))
  }, [attempt, client, foreground, navigate])

  const fetchSystemInfo = async () => {
    if (!client || operationPending || !canStartProvisioningOperation()) return
    setSystemInfoPending(true)
    setSystemInfoError(null)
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
      setSystemInfoError('暂时无法获取完整设备信息，请重试。')
    } finally {
      setSystemInfoPending(false)
    }
  }

  const resetPasswordForm = () => {
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    setPasswordError(null)
  }

  const changePassword = async () => {
    if (!client || passwordChanging || operationPending) return
    if (newPassword !== confirmPassword) {
      setPasswordError('两次输入的新密码不一致。')
      return
    }
    if (!currentPassword || !newPassword) {
      setPasswordError('请填写当前密码和新密码。')
      return
    }
    if (!canStartProvisioningOperation()) {
      setPasswordError('请回到应用后继续设置。')
      return
    }
    setPasswordChanging(true)
    setPasswordError(null)
    try {
      await client.request('auth.change_password', {
        current_password: currentPassword,
        new_password: newPassword,
      })
      resetPasswordForm()
      setPasswordSheetOpen(false)
      navigate('/devices/connect', { state: { passwordChanged: true } })
    } catch (error) {
      const code = error instanceof Error ? error.message : ''
      setPasswordError(
        code === 'auth.failed'
          ? '当前密码不正确。'
          : code === 'auth.password_rejected'
            ? '设备未接受新密码，请更换后重试。'
            : code === 'auth.required'
              ? '登录已失效，请重新登录后再修改。'
              : '密码修改未完成，请重试。',
      )
    } finally {
      setPasswordChanging(false)
    }
  }

  return (
    <main className="flex flex-1 flex-col bg-background px-5 pb-8 pt-8">
      <h1 className="text-xl font-semibold">设备状态</h1>
      {status ? (
        <dl className="mt-5 divide-y divide-border overflow-hidden rounded-xl border border-border">
          <StatusRow label="设备名称" value={String(status.hostname ?? '—')} />
          <StatusRow label="当前网络" value={wifiName(status.wifi)} />
          <div className="px-4 py-3">
            <dt className="text-sm text-muted-foreground">IP 地址</dt>
            <dd className="mt-1 space-y-1">
              {ipAddresses(status.wifi).map((address) => (
                <span className="block break-all" key={address}>
                  {address}
                </span>
              ))}
            </dd>
          </div>
          <StatusRow label="运行时间" value={uptime(status.uptime_seconds)} />
        </dl>
      ) : (
        <p className="mt-4 text-sm text-muted-foreground">{message}</p>
      )}

      <section className="mt-6 rounded-xl border border-border p-4">
        <h2 className="font-semibold">完整设备信息</h2>
        <p className="mt-1 text-sm leading-5 text-muted-foreground">
          按需读取硬件、系统和连接信息。
        </p>
        <Button
          variant="outline"
          className="mt-4 w-full gap-2"
          disabled={operationPending}
          onClick={() => void fetchSystemInfo()}
        >
          {systemInfoPending ? (
            <RefreshCw aria-hidden="true" className="animate-spin" size={16} />
          ) : (
            <MonitorCog aria-hidden="true" size={16} />
          )}
          {systemInfo ? '刷新完整设备信息' : '获取完整设备信息'}
        </Button>
        {systemInfoError && (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <AlertCircle aria-hidden="true" className="mt-0.5 shrink-0" size={17} />
            {systemInfoError}
          </div>
        )}
        {systemInfo && <SystemInfoDetails value={systemInfo} />}
      </section>

      <section className="mt-6 rounded-xl border border-border p-4">
        <div className="flex items-start gap-3">
          <div className="rounded-lg bg-muted p-2 text-foreground">
            <KeyRound aria-hidden="true" size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold">安全设置</h2>
            <p className="mt-1 text-sm leading-5 text-muted-foreground">
              修改当前 Ubuntu 用户的登录密码。
            </p>
          </div>
        </div>
        <Button
          variant="outline"
          className="mt-4 w-full"
          disabled={operationPending}
          onClick={() => setPasswordSheetOpen(true)}
        >
          修改登录密码
        </Button>
      </section>

      {!status && (
        <Button
          variant="outline"
          className="mt-6"
          disabled={operationPending}
          onClick={() => setAttempt((value) => value + 1)}
        >
          重试
        </Button>
      )}
      <Button
        variant="outline"
        className="mt-4"
        disabled={operationPending}
        onClick={() => navigate('/devices/network')}
      >
        重新选择网络
      </Button>
      <Button
        className="mt-3"
        disabled={operationPending}
        onClick={() => {
          void clearProvisioningClient()
          navigate('/home?tab=profile')
        }}
      >
        完成
      </Button>

      <Drawer
        open={passwordSheetOpen}
        onOpenChange={(open) => {
          if (passwordChanging) return
          setPasswordSheetOpen(open)
          if (!open) resetPasswordForm()
        }}
      >
        <DrawerContent className="max-h-[90vh]">
          <DrawerHeader>
            <DrawerTitle className="text-center">修改登录密码</DrawerTitle>
            <DrawerDescription className="mt-2 text-center">
              修改成功后，需要使用新密码重新登录设备。
            </DrawerDescription>
          </DrawerHeader>
          <div className="overflow-y-auto px-5 pb-2 pt-4">
            <PasswordInput
              id="current-password"
              label="当前密码"
              value={currentPassword}
              onChange={setCurrentPassword}
              disabled={passwordChanging}
            />
            <PasswordInput
              id="new-password"
              className="mt-4"
              label="新密码"
              value={newPassword}
              onChange={(value) => {
                setNewPassword(value)
                setPasswordError(null)
              }}
              disabled={passwordChanging}
            />
            <PasswordInput
              id="confirm-password"
              className="mt-4"
              label="确认新密码"
              value={confirmPassword}
              onChange={(value) => {
                setConfirmPassword(value)
                setPasswordError(null)
              }}
              error={passwordError ?? undefined}
              disabled={passwordChanging}
            />
          </div>
          <DrawerFooter>
            <Button disabled={passwordChanging} onClick={() => void changePassword()}>
              {passwordChanging ? '正在修改…' : '确认修改'}
            </Button>
            <Button
              variant="ghost"
              disabled={passwordChanging}
              onClick={() => {
                resetPasswordForm()
                setPasswordSheetOpen(false)
              }}
            >
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </main>
  )
}

function StatusRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="px-4 py-3">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words">{value}</dd>
    </div>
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
  if (typeof value === 'number') {
    if (path.endsWith('_bytes_per_second')) return `${formatBytes(value)}/秒`
    if (path.endsWith('_bytes')) return formatBytes(value)
    if (path.endsWith('_percent')) return `${value}%`
    if (path.endsWith('uptime_seconds')) return uptime(value)
    return String(value)
  }
  return String(value)
}

function formatBytes(value: number): string {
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

function wifiName(value: unknown): string {
  if (!value || typeof value !== 'object') return '—'
  const ssid = (value as { ssid?: unknown }).ssid
  return ssid instanceof Uint8Array ? decodeSsidForDisplay(ssid).label : '—'
}

function ipAddresses(value: unknown): string[] {
  if (!value || typeof value !== 'object') return ['—']
  const addresses = (value as { ip_addresses?: unknown }).ip_addresses
  return Array.isArray(addresses) && addresses.every((item) => typeof item === 'string')
    ? addresses.length > 0
      ? addresses
      : ['—']
    : ['—']
}

function uptime(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  const days = Math.floor(value / 86_400)
  const hours = Math.floor((value % 86_400) / 3600)
  const minutes = Math.floor((value % 3600) / 60)
  if (days) return `${days} 天 ${hours} 小时`
  return hours ? `${hours} 小时 ${minutes} 分钟` : `${minutes} 分钟`
}
