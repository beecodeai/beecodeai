import { ArrowLeft, ArrowRight, Server } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button, Input } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { createClient } from '@/lib/sdk/client'
import { getServerUrl, normalizeServerUrl } from '@/services/server-url'
import { isTauri } from '@/utils/platform'

interface SetupScreenProps {
  onComplete: (url: string) => void | Promise<void>
  onCancel?: () => void
}

export function SetupScreen({ onComplete, onCancel }: SetupScreenProps) {
  // 桌面不预填 localhost（Tauri origin 不是 Server，避免首启显示错误地址）；手机/Web 保持默认。
  const [url, setUrl] = useState(() => getServerUrl() ?? (isTauri() ? '' : 'http://localhost:9630'))
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [visible, setVisible] = useState(false)
  const operationRef = useRef(0)
  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 50)
    return () => {
      clearTimeout(timer)
      operationRef.current++
    }
  }, [])

  async function handleConnect() {
    const operation = ++operationRef.current
    setTesting(true)
    setError('')
    let client: ReturnType<typeof createClient> | null = null
    try {
      const normalized = normalizeServerUrl(url)
      client = createClient({ url: normalized, requestTimeoutMs: 10_000 })
      await client.server.health()
      await client.close().catch(() => undefined)
      client = null
      if (operationRef.current !== operation) return
      await onComplete(normalized)
    } catch (cause) {
      if (operationRef.current !== operation) return
      setError(errorText(cause))
    } finally {
      if (client) await client.close().catch(() => undefined)
      if (operationRef.current === operation) setTesting(false)
    }
  }

  function handleCancel() {
    operationRef.current++
    onCancel?.()
  }

  return (
    <main className="relative flex h-full items-center justify-center bg-background px-6">
      {onCancel && (
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回"
          className="absolute left-3 top-[calc(var(--safe-area-top)+0.75rem)]"
          onClick={handleCancel}
        >
          <ArrowLeft size={20} />
        </Button>
      )}
      <div
        className={`w-full max-w-md transition-all ${visible ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'}`}
      >
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10">
            <Server className="text-primary" size={32} />
          </div>
          <h1 className="text-2xl font-bold">{onCancel ? '更换服务器' : '连接艺爪编程服务器'}</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            所有电脑和业务数据都通过这个服务器管理
          </p>
        </div>
        <label className="mb-2 block text-sm font-medium" htmlFor="server-url">
          服务器地址
        </label>
        <Input
          id="server-url"
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          placeholder="http://server.example.com:9630"
          autoCapitalize="none"
          autoCorrect="off"
          disabled={testing}
        />
        {error && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {error}
          </p>
        )}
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
