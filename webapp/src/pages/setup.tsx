import { ArrowRight, Wifi } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Button, Input } from '@/components/ui'
import { APP_ENV } from '@/constants/env'
import { useVisualViewportHeight } from '@/hooks/use-visual-viewport-height'
import { getDaemonUrl, initClient, setDaemonUrl } from '@/services/agent-client'

function parseDaemonUrl(url: string): { ip: string; port: string } | null {
  const parts = url.split(':')
  if (parts.length === 2 && parts[0] && parts[1]) return { ip: parts[0], port: parts[1] }
  return null
}

interface SetupScreenProps {
  onComplete: () => void
}

export function SetupScreen({ onComplete }: SetupScreenProps) {
  useVisualViewportHeight()

  const [ip, setIp] = useState(() => parseDaemonUrl(getDaemonUrl() ?? '')?.ip ?? 'localhost')
  const [port, setPort] = useState(() => parseDaemonUrl(getDaemonUrl() ?? '')?.port ?? '9628')
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 50)
    return () => clearTimeout(timer)
  }, [])

  async function handleConnect() {
    setTesting(true)
    setError('')
    try {
      let cleanIp = ip.trim()
      let cleanPort = port.trim()
      if (cleanIp.includes(':')) {
        const parts = cleanIp.split(':')
        cleanIp = parts[0]
        cleanPort = parts[1] || cleanPort
      }

      const url = `http://${cleanIp}:${cleanPort}`
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 10000)
      const res = await fetch(`${url}/api/status`, { signal: controller.signal })
      clearTimeout(timeout)
      const data = await res.json()
      if (data.status === 'ok') {
        setDaemonUrl(`${cleanIp}:${cleanPort}`)
        initClient(`${cleanIp}:${cleanPort}`)
        toast.success('连接成功')
        onComplete()
      } else {
        setError('连接失败：服务状态异常')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '连接失败')
    } finally {
      setTesting(false)
    }
  }

  const canConnect = ip.trim() && port.trim()

  return (
    <div className="flex flex-col items-center justify-center min-h-full px-6 gap-6">
      {/* Icon with fade-in */}
      <div
        className={`transition-all duration-500 ease-out ${
          visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4'
        }`}
      >
        <div className="w-20 h-20 rounded-2xl bg-primary/10 flex items-center justify-center">
          <Wifi size={36} className="text-primary" />
        </div>
      </div>

      {/* Title with staggered fade-in */}
      <div
        className={`text-center transition-all duration-500 ease-out delay-100 ${
          visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4'
        }`}
      >
        <h1 className="text-xl font-bold text-foreground mb-1.5">连接你的电脑</h1>
        <p className="text-sm text-muted-foreground">
          输入运行 beecodeai-daemon-{APP_ENV} 的电脑 IP 地址
        </p>
      </div>

      {/* Input fields with fade-in */}
      <div
        className={`flex items-center gap-2 w-full max-w-sm transition-all duration-500 ease-out delay-200 ${
          visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4'
        }`}
      >
        <Input
          type="text"
          value={ip}
          onChange={(e) => setIp(e.target.value)}
          placeholder="IP 地址"
          className="flex-1 h-11 text-base"
        />
        <span className="text-lg font-bold text-muted-foreground shrink-0">:</span>
        <Input
          type="text"
          value={port}
          onChange={(e) => setPort(e.target.value)}
          placeholder="端口"
          className="w-24 h-11 text-base"
        />
      </div>

      {/* Error message */}
      {error && (
        <div className="w-full max-w-sm transition-all duration-300 animate-page-enter">
          <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm">
            <span className="shrink-0 mt-0.5">⚠</span>
            <span>{error}</span>
          </div>
        </div>
      )}

      {/* Connect button with fade-in */}
      <div
        className={`w-full max-w-sm transition-all duration-500 ease-out delay-300 ${
          visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4'
        }`}
      >
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={handleConnect}
          disabled={testing || !canConnect}
        >
          {testing && (
            <div className="w-4 h-4 border-2 border-primary-foreground border-t-transparent rounded-full animate-spin mr-2" />
          )}
          {testing ? '连接中' : '连接'}
          {!testing && <ArrowRight size={16} className="ml-1.5" />}
        </Button>
      </div>
    </div>
  )
}
