/**
 * Google Antigravity 登录弹层（首跑 / 电脑详情 / Agent 表单共用）。
 *
 * 打开即发起 agy login --no-browser 拿到 Google 授权链接；用户打开链接完成授权后
 * 把授权码或完整回调 URL 粘回输入框提交给 CLI。关闭/取消必须取消服务端尝试。
 */
import { Check, Copy, ExternalLink, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'
import { LoginErrorBlock } from '@/components/login-error-block'
import { Button } from '@/components/ui'
import { Input } from '@/components/ui/input'
import { Modal } from '@/components/ui/modal'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { openLinkInBrowser } from '@/utils/open-link'

type Phase = 'starting' | 'ready' | 'submitting' | 'failed'

export function AntigravityLoginModal({
  open,
  onOpenChange,
  computerId,
  onSucceeded,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  computerId: number
  onSucceeded: () => void
}) {
  const [phase, setPhase] = useState<Phase>('starting')
  const [authUrl, setAuthUrl] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [errorDetail, setErrorDetail] = useState('')
  const attemptRef = useRef<string | null>(null)
  const onSucceededRef = useRef(onSucceeded)
  const onOpenChangeRef = useRef(onOpenChange)
  onSucceededRef.current = onSucceeded
  onOpenChangeRef.current = onOpenChange
  const { copy, copied } = useClipboard()

  const cancelAttempt = useCallback(
    (attemptIdOverride?: string) => {
      const attemptId = attemptIdOverride ?? attemptRef.current
      if (!attemptId) return
      if (attemptRef.current === attemptId) attemptRef.current = null
      const client = getClient()
      if (!client) return
      void client.antigravity.authCancel({ computerId, attemptId }).catch(() => undefined)
    },
    [computerId],
  )

  const reset = useCallback(() => {
    setPhase('starting')
    setAuthUrl('')
    setCode('')
    setError('')
    setErrorDetail('')
  }, [])

  const start = useCallback(async () => {
    const client = getClient()
    if (!client) {
      setError('未连接服务器')
      setErrorDetail('')
      setPhase('failed')
      return
    }
    cancelAttempt()
    const attemptId = uuidv4()
    attemptRef.current = attemptId
    reset()
    try {
      const result = await client.antigravity.authStart({ computerId, attemptId })
      if (attemptRef.current !== attemptId) {
        // 弹层在拿到链接前被关掉：补一次取消，避免留下悬挂的 agy login 进程。
        const current = getClient()
        if (current) {
          void current.antigravity.authCancel({ computerId, attemptId }).catch(() => undefined)
        }
        return
      }
      setAuthUrl(result.url)
      setPhase('ready')
      void openLinkInBrowser(result.url)
    } catch (cause) {
      if (attemptRef.current !== attemptId) return
      attemptRef.current = null
      setError(errorText(cause))
      setErrorDetail('')
      setPhase('failed')
    }
  }, [cancelAttempt, computerId, reset])

  useEffect(() => {
    if (!open) {
      reset()
      return
    }
    void start()
    return () => cancelAttempt()
  }, [cancelAttempt, open, reset, start])

  const close = useCallback(() => {
    cancelAttempt()
    onOpenChangeRef.current(false)
  }, [cancelAttempt])

  const submitCode = useCallback(async () => {
    const client = getClient()
    const attemptId = attemptRef.current
    const trimmed = code.trim()
    if (!client || !attemptId || !trimmed) return
    setPhase('submitting')
    setError('')
    setErrorDetail('')
    try {
      const result = await client.antigravity.authSubmitCode({
        computerId,
        attemptId,
        code: trimmed,
      })
      if (attemptRef.current !== attemptId) return
      if (result.status === 'succeeded') {
        attemptRef.current = null
        onSucceededRef.current()
        onOpenChangeRef.current(false)
        return
      }
      attemptRef.current = null
      const message =
        result.status === 'expired'
          ? '登录链接已过期，请重试'
          : result.status === 'cancelled'
            ? 'Google 授权已取消，请重试'
            : result.error || 'Google 账号登录失败，请重试'
      setError(message)
      setErrorDetail(result.errorDetail ?? '')
      setPhase('failed')
    } catch (cause) {
      if (attemptRef.current !== attemptId) return
      // 超时 / 网络错误可能留着服务端进行中的登录进程，先取消再让用户重试。
      cancelAttempt()
      setError(errorText(cause))
      setErrorDetail('')
      setPhase('failed')
    }
  }, [cancelAttempt, code, computerId])

  const submitting = phase === 'submitting'
  const failed = phase === 'failed'
  const starting = phase === 'starting'
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) close()
      }}
      busy={submitting}
      variant="edit"
      bodyClassName="pt-2 pb-2"
      className="max-md:[&>footer]:pb-4 max-md:top-[clamp(8px,calc((var(--app-height,100vh)_-_344px)_/_2),8vh)] max-md:max-h-[calc(var(--app-height,100vh)_-_16px)]"
      description={
        failed ? (
          <span role="alert" className="text-red-600">
            {error}
          </span>
        ) : starting ? (
          '正在获取授权链接…'
        ) : (
          '可通过下方链接获取授权码。'
        )
      }
      title="登录 Google Antigravity"
      footer={
        <div className="flex w-full flex-col gap-2">
          {!starting && (
            <Button
              size="lg"
              disabled={submitting || (!failed && !code.trim())}
              onClick={failed ? start : submitCode}
            >
              {submitting && <Loader2 className="mr-2 animate-spin" size={16} />}
              {failed ? '重试' : submitting ? '登录中' : '完成登录'}
            </Button>
          )}
          <Button variant="outline" size="lg" disabled={submitting} onClick={close}>
            取消
          </Button>
        </div>
      }
    >
      {starting ? null : failed ? (
        <LoginErrorBlock
          error={error}
          errorDetail={errorDetail}
          runtimeLabel="Google Antigravity"
          runtimeType="antigravity"
        />
      ) : (
        <>
          <div className="flex items-center gap-2 rounded-[var(--radius)] bg-muted pl-3 pr-1">
            <a
              aria-label="打开 Google 授权页"
              className="flex min-w-0 flex-1 items-center gap-2 text-sm text-accent-foreground leading-6 h-11"
              href={authUrl}
              onClick={(e) => {
                e.preventDefault()
                if (!submitting) void openLinkInBrowser(authUrl)
              }}
            >
              <span className="text-scroll flex-1">{authUrl}</span>
              <ExternalLink className="shrink-0" size={16} />
            </a>
            <Button
              size="icon"
              variant="ghost"
              disabled={submitting}
              aria-label={copied ? '已复制' : '复制链接'}
              title="复制链接"
              onClick={() => copy(authUrl)}
            >
              {copied ? <Check size={17} /> : <Copy size={17} />}
            </Button>
          </div>
          <label
            htmlFor="antigravity-auth-code"
            className="mt-4 mb-2 block text-xs text-muted-foreground"
          >
            授权码
          </label>
          <Input
            id="antigravity-auth-code"
            placeholder="粘贴从 Google 复制的授权码"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            disabled={submitting}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && !submitting) void submitCode()
            }}
          />
        </>
      )}
    </Modal>
  )
}
