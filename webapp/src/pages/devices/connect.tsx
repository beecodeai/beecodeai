import { ChevronLeft, Monitor } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PasswordInput } from '@/components/ui/password-input'
import { admissionFailureMessage, stableAdmissionFailureCode } from '@/features/provisioning/errors'
import {
  beginProvisioningSession,
  canStartProvisioningOperation,
  clearProvisioningClient,
  endConnectRoute,
  getProvisioningClient,
  getProvisioningDevice,
  getProvisioningTransport,
  preserveProvisioningSession,
} from '@/features/provisioning/session'
import type { ProvisioningDeviceInfo } from '@/services/provisioning-store'
import { useProvisioningStore } from '@/services/provisioning-store'

export function DeviceConnect() {
  const navigate = useNavigate()
  const location = useLocation()
  const device = getProvisioningDevice()
  const transport = getProvisioningTransport()
  const [username, setUsername] = useState('ubuntu')
  const [password, setPassword] = useState('')
  const [message, setMessage] = useState('正在建立安全连接…')
  const [loggingIn, setLoggingIn] = useState(false)
  const [admissionDeviceInfo, setAdmissionDeviceInfo] = useState<Record<string, unknown> | null>(
    null,
  )
  const connection = useProvisioningStore((state) => state.connection)
  const storedDeviceInfo = useProvisioningStore((state) => state.deviceInfo)
  useEffect(() => {
    let mounted = true
    if (!device || !transport) {
      navigate('/devices/discover', { replace: true })
    } else if (getProvisioningClient()) {
      setMessage(
        (location.state as { passwordChanged?: boolean } | null)?.passwordChanged
          ? '密码已修改，请使用新密码重新登录。'
          : '连接已准备好，请登录。',
      )
    } else {
      // Strict Mode probes effects by mounting and immediately cleaning up.
      // Defer admission one microtask so the probe cannot create and tear down
      // a native GATT connection before the real route instance starts it.
      queueMicrotask(() => {
        if (!mounted) return
        void beginProvisioningSession(transport, device)
          .then((deviceInfo) => {
            if (!mounted) return
            setAdmissionDeviceInfo(deviceInfo)
            setMessage('连接已准备好，请登录。')
          })
          .catch((error) => {
            if (!mounted) return
            setMessage(
              admissionFailureMessage(stableAdmissionFailureCode(error)) ?? '无法连接设备。',
            )
          })
      })
    }
    // Changing pages must not close the session.  Only an explicit exit,
    // disconnect, or a terminal timeout ends it in the session service.
    return () => {
      mounted = false
      void endConnectRoute()
    }
  }, [device, location.state, navigate, transport])
  if (!device || !transport) return null
  const deviceInfo = admissionDeviceInfo ?? storedDeviceInfo

  const login = async () => {
    const client = getProvisioningClient()
    if (!client || loggingIn) return
    if (!canStartProvisioningOperation()) {
      setMessage('请回到应用后继续设置。')
      return
    }
    setLoggingIn(true)
    setMessage('正在登录…')
    try {
      await client.request('auth.login', { username, password })
      setPassword('')
      preserveProvisioningSession()
      navigate('/devices/network')
    } catch (error) {
      setPassword('')
      setMessage(
        error instanceof Error && error.message === 'auth.failed'
          ? '用户名或密码不正确。'
          : '登录未完成，请重试。',
      )
    } finally {
      setLoggingIn(false)
    }
  }
  return (
    <main className="flex flex-1 flex-col bg-background">
      <header className="flex items-center gap-3 border-b border-border px-4 py-3">
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回"
          onClick={() => {
            void clearProvisioningClient()
            navigate('/devices/discover')
          }}
        >
          <ChevronLeft size={22} />
        </Button>
        <h1 className="text-[17px] font-semibold">连接设备</h1>
      </header>
      <section className="px-5 pb-8 pt-6">
        <h2 className="text-xl font-semibold">
          {deviceInfoValue(deviceInfo, 'hostname') ?? device.name}
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">{message}</p>
        {deviceInfo && (
          <div className="mt-5 rounded-xl border border-border bg-muted/25 px-4 py-3">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Monitor aria-hidden="true" size={17} className="text-primary" />
              Ubuntu 设备信息
            </div>
            <dl className="mt-3 grid grid-cols-[5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
              <dt className="text-muted-foreground">主机名</dt>
              <dd className="break-all text-right">
                {deviceInfoValue(deviceInfo, 'hostname') ?? '—'}
              </dd>
              <dt className="text-muted-foreground">厂商</dt>
              <dd className="break-words text-right">
                {deviceInfoValue(deviceInfo, 'vendor') ?? '—'}
              </dd>
              <dt className="text-muted-foreground">型号</dt>
              <dd className="break-words text-right">
                {deviceInfoValue(deviceInfo, 'model') ?? '—'}
              </dd>
              <dt className="text-muted-foreground">系统</dt>
              <dd className="break-words text-right">
                {[deviceInfoValue(deviceInfo, 'os_name'), deviceInfoValue(deviceInfo, 'os_version')]
                  .filter(Boolean)
                  .join(' ') || '—'}
              </dd>
            </dl>
          </div>
        )}
        <label className="mt-6 block text-sm font-medium" htmlFor="device-username">
          用户名
        </label>
        <Input
          id="device-username"
          className="mt-2"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
        />
        <PasswordInput
          id="device-password"
          className="mt-5"
          label="密码"
          value={password}
          onChange={setPassword}
        />
        <Button
          className="mt-8 w-full"
          disabled={connection !== 'ready' || loggingIn}
          onClick={() => void login()}
        >
          {loggingIn ? '正在登录…' : '登录并继续'}
        </Button>
      </section>
    </main>
  )
}

function deviceInfoValue(
  value: Record<string, unknown> | ProvisioningDeviceInfo | null,
  key: keyof ProvisioningDeviceInfo,
): string | null {
  const field = value?.[key]
  return typeof field === 'string' && field ? field : null
}
