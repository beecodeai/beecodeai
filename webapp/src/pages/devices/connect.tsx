import { ChevronLeft } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { NearbyDevice } from '@/features/provisioning/ble/transport'
import { ProvisioningClient } from '@/features/provisioning/protocol/client'
import {
  clearProvisioningClient,
  getProvisioningTransport,
  setProvisioningClient,
} from '@/features/provisioning/session'
import { useProvisioningStore } from '@/services/provisioning-store'

export function DeviceConnect() {
  const navigate = useNavigate()
  const state = useLocation().state as { device?: NearbyDevice } | null
  const device = state?.device
  const transport = getProvisioningTransport()
  const [username, setUsername] = useState('ubuntu')
  const [password, setPassword] = useState('ubuntu')
  const [client, setClient] = useState<ProvisioningClient | null>(null)
  const [message, setMessage] = useState('正在建立安全连接…')
  const [loggingIn, setLoggingIn] = useState(false)
  const setConnection = useProvisioningStore((state) => state.setConnection)
  useEffect(() => {
    if (!device || !transport) {
      navigate('/devices/discover', { replace: true })
      return
    }
    const nextClient = new ProvisioningClient(transport, device.connectionId, () => {
      setClient(null)
      setMessage('连接已中断，请重新查找并登录。')
    })
    void nextClient
      .connectAndAdmit()
      .then(async () => {
        await nextClient.request('device.info', {})
        setProvisioningClient(nextClient)
        setClient(nextClient)
        setConnection('ready')
        setMessage('连接已准备好，请登录。')
      })
      .catch(async (error) => {
        await nextClient.close()
        setConnection('disconnected')
        setMessage(
          error instanceof Error && error.message === 'protocol.unsupported'
            ? '此设备需要更新 App 或设备软件。'
            : '无法连接设备，请在系统提示中完成配对后重试。',
        )
      })
    return undefined
  }, [device, navigate, setConnection, transport])
  if (!device || !transport) return null

  const login = async () => {
    if (!client || loggingIn) return
    setLoggingIn(true)
    setMessage('正在登录…')
    try {
      await client.request('auth.login', { username, password })
      setPassword('')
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
          disabled={!client || loggingIn}
          onClick={() => void login()}
        >
          {loggingIn ? '正在登录…' : '登录并继续'}
        </Button>
      </section>
    </main>
  )
}
