/**
 * Google Antigravity 登录弹层（首跑 / 电脑详情 / Agent 表单共用）。
 *
 * 打开即发起 agy login --no-browser 拿到 Google 授权链接；用户打开链接完成授权后
 * 把授权码或完整回调 URL 粘回输入框提交给 CLI。关闭/取消必须取消服务端尝试。
 */
import { Loader2 } from 'lucide-react'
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

const GOOGLE_AI_STUDIO_URL = 'https://aistudio.google.com/apikey'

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
  const startedForOpenRef = useRef(false)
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
    setPhase('starting')
    setAuthUrl('')
    setCode('')
    setError('')
    setErrorDetail('')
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
    } catch (cause) {
      if (attemptRef.current !== attemptId) return
      attemptRef.current = null
      setError(errorText(cause))
      setErrorDetail('')
      setPhase('failed')
    }
  }, [cancelAttempt, computerId])

  useEffect(() => {
    if (open) {
      if (!startedForOpenRef.current) {
        startedForOpenRef.current = true
        void start()
      }
      return
    }
    startedForOpenRef.current = false
    cancelAttempt()
    reset()
  }, [cancelAttempt, open, reset, start])

  useEffect(() => () => cancelAttempt(), [cancelAttempt])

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
          ? result.error || '登录链接已过期，请重新获取授权链接'
          : result.status === 'cancelled'
            ? result.error || '登录已取消，请重新获取授权链接'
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
  const showSteps = phase === 'ready' || phase === 'submitting'

  const footer = (
    <>
      <Button variant="outline" size="lg" onClick={close}>
        取消
      </Button>
      {phase === 'failed' ? (
        <Button variant="primary" size="lg" onClick={() => void start()}>
          重试
        </Button>
      ) : showSteps ? (
        <Button
          variant="primary"
          size="lg"
          disabled={submitting || code.trim().length === 0}
          onClick={() => void submitCode()}
        >
          {submitting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
          完成登录
        </Button>
      ) : null}
    </>
  )

  return (
    <Modal
      open={open}
      onOpenChange={(next) => (next ? undefined : close())}
      variant="content"
      className="max-w-lg"
      title="登录 Google Antigravity"
      description="用 Google 账号登录后，可以在这台电脑上使用 Antigravity 的内置模型。"
      footer={footer}
    >
      {phase === 'starting' && (
        <p className="flex items-center gap-2 text-sm leading-6 text-foreground">
          <Loader2 size={16} className="animate-spin" />
          正在获取 Google 授权链接…
        </p>
      )}
      {showSteps && (
        <>
          <p className="text-sm font-medium text-foreground">1. 打开 Google 授权页面</p>
          <div className="mt-2 rounded-[var(--radius)] border border-border bg-muted/40 p-3">
            <p className="break-all font-mono text-xs leading-5 text-muted-foreground">{authUrl}</p>
            <div className="mt-2 flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={submitting}
                onClick={() => void openLinkInBrowser(authUrl)}
              >
                打开授权页面
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={submitting}
                onClick={() => void copy(authUrl)}
              >
                {copied ? '已复制' : '复制链接'}
              </Button>
            </div>
          </div>

          <label
            className="mt-4 block text-sm font-medium text-foreground"
            htmlFor="antigravity-auth-code"
          >
            2. 登录后将授权码或回调 URL 粘贴到下面
          </label>
          <Input
            className="mt-2"
            id="antigravity-auth-code"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="粘贴授权码或完整回调 URL"
            disabled={submitting}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </>
      )}
      {phase === 'failed' && (
        <>
          <p className="text-sm leading-6 text-destructive" role="alert">
            ⚠ {error || 'Google Antigravity 登录未完成，请重试'}
          </p>
          <LoginErrorBlock
            error={error}
            errorDetail={errorDetail}
            runtimeLabel="Google Antigravity"
            runtimeType="antigravity"
          />
        </>
      )}
      <p className="mt-4 text-xs leading-5 text-muted-foreground">
        需要 Google 账号。没有 Google 账号可改用 Gemini API Key（在{' '}
        <button
          type="button"
          className="underline underline-offset-2 hover:text-foreground"
          onClick={() => void openLinkInBrowser(GOOGLE_AI_STUDIO_URL)}
        >
          Google AI Studio
        </button>{' '}
        申请）或选择其它引擎。
      </p>
    </Modal>
  )
}
