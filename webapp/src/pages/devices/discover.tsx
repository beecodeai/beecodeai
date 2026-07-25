import { Bluetooth, ChevronLeft, RefreshCw } from 'lucide-react'
import { useNavigate } from 'react-router'
import { Button } from '@/components/ui/button'

/** Discovery shell. Transport wiring is intentionally kept outside existing daemon state. */
export function DeviceDiscover() {
  const navigate = useNavigate()

  return (
    <main className="flex flex-1 flex-col bg-background">
      <header className="flex items-center gap-3 px-4 py-3 border-b border-border">
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回"
          onClick={() => navigate('/home?tab=profile')}
        >
          <ChevronLeft size={22} />
        </Button>
        <h1 className="text-[17px] font-semibold">添加设备</h1>
      </header>
      <section className="flex flex-1 flex-col items-center px-6 pt-14 text-center">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-primary/10 text-primary">
          <Bluetooth size={30} />
        </div>
        <h2 className="mt-5 text-xl font-semibold">查找附近设备</h2>
        <p className="mt-2 max-w-xs text-sm leading-6 text-muted-foreground">
          请靠近需要设置的 Ubuntu 设备，然后开始查找。
        </p>
        <Button className="mt-7 w-full max-w-sm" onClick={() => navigate('/devices/connect')}>
          <RefreshCw size={18} /> 开始查找
        </Button>
      </section>
    </main>
  )
}
