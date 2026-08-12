import { ArrowRight, Server } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button, Input } from '@/components/ui'
import { useVisualViewportHeight } from '@/hooks/use-visual-viewport-height'
import { createClient } from '@/lib/sdk/client'
import { getServerUrl, normalizeServerUrl, setServerUrl } from '@/services/server-url'

interface SetupScreenProps {
  onComplete: () => void
}

export function SetupScreen({ onComplete }: SetupScreenProps) {
  useVisualViewportHeight()
  const [url, setUrl] = useState(() => getServerUrl() ?? 'http://localhost:9630')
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
      const normalized = normalizeServerUrl(url)
      const client = createClient({ url: normalized, requestTimeoutMs: 10_000 })
      await client.server.health()
      await client.close()
      setServerUrl(normalized)
      onComplete()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法连接 Server')
    } finally {
      setTesting(false)
    }
  }

  return (
    <main className="flex min-h-[var(--visual-viewport-height,100dvh)] items-center justify-center bg-background px-6">
      <div
        className={`w-full max-w-md transition-all ${visible ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'}`}
      >
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10">
            <Server className="text-primary" size={32} />
          </div>
          <h1 className="text-2xl font-bold">连接 BeeCodeAI Server</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            所有电脑和业务数据都通过这个 Server 管理
          </p>
        </div>
        <label className="mb-2 block text-sm font-medium" htmlFor="server-url">
          Server 地址
        </label>
        <Input
          id="server-url"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="http://server.example.com:9630"
          autoCapitalize="none"
          autoCorrect="off"
        />
        {error && <p className="mt-2 text-sm text-destructive">{error}</p>}
        <Button className="mt-5 w-full" size="lg" disabled={testing} onClick={handleConnect}>
          {testing ? (
            '连接中…'
          ) : (
            <>
              连接
              <ArrowRight className="ml-2" size={18} />
            </>
          )}
        </Button>
      </div>
    </main>
  )
}
