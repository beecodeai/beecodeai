import { ChevronLeft } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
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
import { useProvisioningStore } from '@/services/provisioning-store'

export function DeviceConnect() {
  const navigate = useNavigate()
  const device = getProvisioningDevice()
  const transport = getProvisioningTransport()
  const [username, setUsername] = useState('ubuntu')
  const [password, setPassword] = useState('ubuntu')
  const [message, setMessage] = useState('正在建立安全连接…')
  const [loggingIn, setLoggingIn] = useState(false)
  const connection = useProvisioningStore((state) => state.connection)
  useEffect(() => {
    let mounted = true
    if (!device || !transport) {
      navigate('/devices/discover', { replace: true })
    } else if (getProvisioningClient()) {
      setMessage('连接已准备好，请登录。')
    } else {
      // Strict Mode probes effects by mounting and immediately cleaning up.
      // Defer admission one microtask so the probe cannot create and tear down
      // a native GATT connection before the real route instance starts it.
      queueMicrotask(() => {
        if (!mounted) return
        void beginProvisioningSession(transport, device)
          .then(() => {
            if (!mounted) return
            setMessage('连接已准备好，请登录。')
          })
          .catch((error) => {
            if (!mounted) return
            setMessage(admissionFailureMessage(error))
          })
      })
    }
    // Changing pages must not close the session.  Only an explicit exit,
    // disconnect, or a terminal timeout ends it in the session service.
    return () => {
      mounted = false
      void endConnectRoute()
    }
  }, [device, navigate, transport])
  if (!device || !transport) return null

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
      <section className="px-5 pt-8">
        <h2 className="text-xl font-semibold">{device.name}</h2>
        <p className="mt-2 text-sm text-muted-foreground">{message}</p>
        <label className="mt-8 block text-sm font-medium" htmlFor="device-username">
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
        <label className="mt-5 block text-sm font-medium" htmlFor="device-password">
          密码
        </label>
        <Input
          id="device-password"
          className="mt-2"
          type="password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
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

function admissionFailureMessage(error: unknown): string {
  const code = error instanceof Error ? error.message : ''
  if (code === 'protocol.unsupported') return '此设备需要更新 App 或设备软件。'
  if (code === 'transport.pairing_required')
    return '配对未完成，请在系统配对提示中确认后重新选择设备。'
  if (code === 'transport.timeout') return '连接时间已到，请重新选择设备后重试。'
  return '无法连接设备，请在系统提示中完成配对后重试。'
}
