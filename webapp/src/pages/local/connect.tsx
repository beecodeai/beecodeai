import { ArrowLeft, Loader2, MessageCircle } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { BrandMark } from '@/components/brand-mark'
import { Button, Input } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { localRuntime } from '@/services/local-runtime'

type Phase = 'form' | 'connecting' | 'failed'

/** 首次接入要解压运行环境，最长等 5 分钟；超时给一句能行动的话，不无限转。 */
const CONNECT_TIMEOUT_MS = 5 * 60_000
const POLL_INTERVAL_MS = 700

/**
 * 接入配置页：粘贴服务器管理员给的配置码，把这台手机接入已有服务器。
 *
 * 预校验和 enroll 在原生里同步完成，失败当场给原因；成功后才进入「正在准备运行环境 /
 * 正在连接服务器」的等待（首次接入要装运行环境）。等待中也在这页，可取消。
 */
export function LocalConnectPage() {
  const navigate = useNavigate()
  const [code, setCode] = useState('')
  const [phase, setPhase] = useState<Phase>('form')
  const [step, setStep] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const cancelledRef = useRef(false)
  const operationRef = useRef(0)
  /** 这次接入是否已经写过配置：没写过时返回不能动单独使用已有的守护进程配置。 */
  const writtenRef = useRef(false)

  useEffect(() => {
    return () => {
      cancelledRef.current = true
      operationRef.current++
    }
  }, [])

  /** 等待接入器真的起来：running 成功、stopped 带上原因失败。 */
  const waitForDaemon = useCallback(
    async (operation: number) => {
      const deadline = Date.now() + CONNECT_TIMEOUT_MS
      while (Date.now() < deadline) {
        if (cancelledRef.current || operationRef.current !== operation) return
        const status = await localRuntime.status().catch(() => null)
        if (cancelledRef.current || operationRef.current !== operation) return
        const daemon = status?.daemon
        if (daemon) {
          if (daemon.state === 'running') {
            navigate('/local', { replace: true })
            return
          }
          if (daemon.state === 'stopped' && daemon.detail) {
            setPhase('failed')
            setError(daemon.detail)
            return
          }
          if (daemon.state === 'starting' && daemon.detail) setStep(daemon.detail)
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
      }
      if (cancelledRef.current || operationRef.current !== operation) return
      setPhase('failed')
      setError('接入超时，请检查网络后重试。')
    },
    [navigate],
  )

  const connect = useCallback(async () => {
    if (busy) return
    const value = code.trim()
    if (!value) {
      setError('请粘贴配置码。')
      return
    }
    const operation = ++operationRef.current
    setBusy(true)
    setError('')
    try {
      await localRuntime.connectDaemon(value, 'daemon')
      if (operationRef.current !== operation) return
      writtenRef.current = true
      setPhase('connecting')
      setStep('正在准备运行环境…')
      await waitForDaemon(operation)
    } catch (cause) {
      if (operationRef.current !== operation) return
      setPhase('form')
      setError(errorText(cause))
    } finally {
      if (operationRef.current === operation) setBusy(false)
    }
  }, [busy, code, waitForDaemon])

  /**
   * 取消/返回：只有这次接入已经写过配置才清理。
   *
   * 表单还没提交、配置码打错时返回，不能动单独使用已有的守护进程配置。
   */
  const leave = useCallback(async () => {
    cancelledRef.current = true
    operationRef.current++
    if (writtenRef.current) {
      writtenRef.current = false
      await localRuntime.uninstallDaemon().catch(() => undefined)
    }
    navigate(-1)
  }, [navigate])

  return (
    <main className="relative flex h-full flex-col bg-background px-5 pb-[calc(var(--safe-area-bottom)+1.5rem)] pt-[calc(var(--safe-area-top)+3rem)]">
      <Button
        variant="ghost"
        size="icon"
        aria-label="返回"
        className="absolute left-3 top-[calc(var(--safe-area-top)+0.75rem)]"
        disabled={busy}
        onClick={() => void leave()}
      >
        <ArrowLeft size={20} />
      </Button>
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col">
        <div className="mb-6 text-center">
          <BrandMark className="mx-auto mb-4 h-auto w-12 text-brand" />
          <h1 className="text-2xl font-bold">接入已有服务器</h1>
          <p className="mt-2 text-[15px] leading-6 text-muted-foreground">
            粘贴配置码，把这台手机接入服务器。
          </p>
        </div>

        <div className="space-y-4">
          {/* 正在接入时表单已经没有可操作性，隐藏掉，只留进度和取消。 */}
          {phase === 'connecting' ? null : (
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="daemon-code">
                配置码
              </label>
              <Input
                id="daemon-code"
                value={code}
                onChange={(event) => {
                  setCode(event.target.value)
                  setError('')
                }}
                placeholder="粘贴配置码"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                disabled={busy}
              />
              <p className="mt-1.5 text-xs text-muted-foreground">由服务器管理员提供。</p>
            </div>
          )}

          {phase === 'connecting' ? (
            <div className="py-6 text-center">
              <Loader2 className="mx-auto size-8 animate-spin text-primary" />
              <p className="mt-4 text-[17px] leading-6 font-medium text-foreground">正在接入</p>
              <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                {step || '正在连接服务器…'}
              </p>
              <div className="relative mx-auto mt-5 h-1 w-full max-w-[280px] overflow-hidden rounded-full bg-muted">
                <div className="absolute inset-y-0 animate-indeterminate-bar rounded-full bg-primary/60" />
              </div>
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}

          {phase === 'connecting' ? (
            <Button variant="secondary" size="lg" className="w-full" onClick={() => void leave()}>
              取消接入
            </Button>
          ) : (
            <Button className="w-full" size="lg" disabled={busy} onClick={() => void connect()}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : '接入'}
            </Button>
          )}
        </div>

        <div className="mt-auto pt-10">
          <div className="flex justify-center">
            <button
              type="button"
              className="flex items-center gap-2 text-sm text-primary"
              onClick={() => navigate('/help')}
            >
              <MessageCircle size={18} />
              遇到问题？帮助中心
            </button>
          </div>
        </div>
      </div>
    </main>
  )
}
