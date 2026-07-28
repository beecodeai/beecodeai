import { ChevronLeft } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { NearbyDevice } from '@/features/provisioning/ble/transport'

export function DeviceConnect() {
  const navigate = useNavigate()
  const device = (useLocation().state as { device?: NearbyDevice } | null)?.device
  const [username, setUsername] = useState('ubuntu')
  const [password, setPassword] = useState('ubuntu')
  useEffect(() => {
    if (!device) navigate('/devices/discover', { replace: true })
  }, [device, navigate])
  if (!device) return null
  return (
    <main className="flex flex-1 flex-col bg-background">
      <header className="flex items-center gap-3 border-b border-border px-4 py-3">
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回"
          onClick={() => navigate('/devices/discover')}
        >
          <ChevronLeft size={22} />
        </Button>
        <h1 className="text-[17px] font-semibold">连接设备</h1>
      </header>
      <section className="px-5 pt-8">
        <h2 className="text-xl font-semibold">{device.name}</h2>
        <p className="mt-2 text-sm text-muted-foreground">完成配对后，请使用设备上的账户登录。</p>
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
        <Button className="mt-8 w-full" disabled>
          正在连接设备…
        </Button>
      </section>
    </main>
  )
}
