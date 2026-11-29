/**
 * CodeBuddy 登录弹层（首跑 / Agent 表单共用；电脑详情页复用同一套站点选项和状态机）。
 *
 * 只承载「选站点 → 浏览器授权 → 成功/过期/失败」；不承载模型列表，也不提供退出/切换。
 */
import { Check, ChevronRight, Copy, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { useClipboard } from '@/hooks/use-clipboard'
import type { CodeBuddyAuthEnvironment } from '@/lib/schemas/runtime-api'
import { errorText } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { openLinkInBrowser } from '@/utils/open-link'

type Phase = 'sites' | 'generating' | 'waiting' | 'checking' | 'failed'

/**
 * 站点选择：所有出现「国内站 / 国际站」的地方共用这一份。
 *
 * 定稿（负责人 2026-11-29 01:30，对齐 39240 的整行描边样式）：
 * 每个站点是一整行描边按钮——标题 + 一行说明 + 右箭头；国内站主色标题 + 50% 主色描边，
 * 国际站中性描边。没有图标、没有实心底、没有推荐徽标。
 */
export function CodeBuddySiteOptions({
  onChoose,
  disabled = false,
}: {
  onChoose: (environment: CodeBuddyAuthEnvironment) => void
  disabled?: boolean
}) {
  const options: Array<{
    environment: CodeBuddyAuthEnvironment
    title: string
    description: string
  }> = [
    {
      environment: 'internal',
      title: '国内站',
      description: 'CodeBuddy 国内站账号登录',
    },
    {
      environment: 'external',
      title: '国际站',
      description: 'CodeBuddy 国际站账号登录',
    },
  ]

  return (
    <div className="flex flex-col gap-3 pt-1">
      {options.map((option, index) => {
        const primary = index === 0
        return (
          <button
            key={option.environment}
            type="button"
            disabled={disabled}
            onClick={() => onChoose(option.environment)}
            className={cn(
              'flex min-h-[72px] w-full items-center gap-3 rounded-[var(--radius)] border bg-background px-4 py-3 text-left transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60',
              primary ? 'border-primary/50' : 'border-border',
            )}
          >
            <span className="min-w-0 flex-1">
              <span
                className={cn(
                  'block text-[16px] font-medium',
                  primary ? 'text-primary' : 'text-foreground',
                )}
              >
                {option.title}
              </span>
              <span className="mt-0.5 block text-[13px] leading-5 text-muted-foreground">
                {option.description}
              </span>
            </span>
            <ChevronRight size={18} className="shrink-0 text-muted-foreground/60" />
          </button>
        )
      })}
    </div>
  )
}

/**
 * 登录失败的就地错误块：原始错误直接展开（超长限高滚动），右侧一个复制图标。
 *
 * 不做「查看详情」二级弹层：失败只有这一个状态，中文原因在弹层说明里，
 * 原始错误在这里；复制内容 = 中文原因 + 原始错误。
 */
export function CodeBuddyLoginError({
  error,
  errorDetail,
}: {
  error: string | null
  errorDetail: string | null
}) {
  const { copy, copied } = useClipboard()
  const detail = errorDetail?.trim()
  if (!detail) return null
  const reason = error ?? 'CodeBuddy 登录未完成，请重试'
  return (
    <div className="mt-3 flex items-start gap-2 rounded-[var(--radius)] border border-border bg-muted/40 p-3">
      <pre className="max-h-32 min-w-0 flex-1 overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-5 text-muted-foreground">
        {detail}
      </pre>
      <button
        type="button"
        aria-label={copied ? '已复制' : '复制错误信息'}
        title={copied ? '已复制' : '复制错误信息'}
        onClick={() =>
          void copy(
            `【艺爪编程 登录失败】\n软件: CodeBuddy (codebuddy)\n原因: ${reason}\n— 详情 —\n${detail}`,
          )
        }
        className="flex size-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        {copied ? <Check size={15} /> : <Copy size={15} />}
      </button>
    </div>
  )
}

export function CodeBuddyLoginModal({
  open,
  onOpenChange,
  computerId,
  onVerify,
  onSucceeded,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  computerId: number
  onVerify: () => Promise<boolean>
  onSucceeded: () => void
}) {
  const [phase, setPhase] = useState<Phase>('sites')
  const [secondsLeft, setSecondsLeft] = useState(0)
  const [authUrl, setAuthUrl] = useState('')
  const [linkExpiresAt, setLinkExpiresAt] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [errorDetail, setErrorDetail] = useState('')
  const attemptRef = useRef<string | null>(null)
  const environmentRef = useRef<CodeBuddyAuthEnvironment>('internal')
  const verifyRef = useRef(onVerify)
  const succeededRef = useRef(onSucceeded)
  verifyRef.current = onVerify
  succeededRef.current = onSucceeded

  const cancelAttempt = useCallback(() => {
    const attemptId = attemptRef.current
    attemptRef.current = null
    if (!attemptId) return
    const client = getClient()
    if (!client) return
    void client.codebuddy.authCancel({ computerId, attemptId }).catch(() => undefined)
  }, [computerId])

  const reset = useCallback(() => {
    setPhase('sites')
    setSecondsLeft(0)
    setAuthUrl('')
    setLinkExpiresAt(null)
    setError('')
    setErrorDetail('')
  }, [])

  useEffect(() => {
    if (open) return
    cancelAttempt()
    reset()
  }, [cancelAttempt, open, reset])

  const start = useCallback(
    async (environment: CodeBuddyAuthEnvironment) => {
      const client = getClient()
      if (!client) return
      environmentRef.current = environment
      const attemptId = uuidv4()
      attemptRef.current = attemptId
      setPhase('generating')
      setError('')
      try {
        const result = await client.codebuddy.authStart({ computerId, attemptId, environment })
        if (attemptRef.current !== attemptId) return
        setAuthUrl(result.authUrl)
        setLinkExpiresAt(result.linkExpiresAt)
        setPhase('waiting')
        await openLinkInBrowser(result.authUrl)
      } catch (cause) {
        if (attemptRef.current !== attemptId) return
        cancelAttempt()
        setError(errorText(cause))
        setPhase('failed')
      }
    },
    [cancelAttempt, computerId],
  )

  const verifyAfterDeadline = useCallback(async () => {
    attemptRef.current = null
    setPhase('checking')
    try {
      const loggedIn = await verifyRef.current()
      if (!loggedIn) {
        setLinkExpiresAt(null)
        setError('登录链接已过期，请重新生成')
        setPhase('failed')
        return
      }
      succeededRef.current()
      onOpenChange(false)
    } catch {
      setLinkExpiresAt(null)
      setError('登录链接已过期，请重新生成')
      setPhase('failed')
    }
  }, [onOpenChange])

  useEffect(() => {
    if (phase !== 'waiting' || linkExpiresAt === null) return
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((linkExpiresAt - Date.now()) / 1000))
      setSecondsLeft(remaining)
      if (remaining <= 0) void verifyAfterDeadline()
    }
    tick()
    const timer = setInterval(tick, 1_000)
    return () => clearInterval(timer)
  }, [linkExpiresAt, phase, verifyAfterDeadline])

  useEffect(() => {
    if (phase !== 'waiting') return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      if (cancelled) return
      const client = getClient()
      const attemptId = attemptRef.current
      if (!client || !attemptId) return
      try {
        const result = await client.codebuddy.authStatus({ computerId, attemptId })
        if (cancelled || attemptRef.current !== attemptId) return
        if (result.status === 'succeeded') {
          attemptRef.current = null
          succeededRef.current()
          onOpenChange(false)
          return
        }
        if (result.status === 'failed' || result.status === 'expired') {
          attemptRef.current = null
          setLinkExpiresAt(null)
          setError(
            result.error ||
              (result.status === 'expired'
                ? '登录链接已过期，请重新生成'
                : 'CodeBuddy 登录未完成，请重试'),
          )
          setErrorDetail(result.errorDetail ?? '')
          setPhase('failed')
          return
        }
        timer = setTimeout(() => void poll(), 1_000)
      } catch (cause) {
        if (cancelled) return
        attemptRef.current = null
        setError(errorText(cause))
        setPhase('failed')
      }
    }
    timer = setTimeout(() => void poll(), 1_000)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [computerId, onOpenChange, phase])

  const regenerate = useCallback(async () => {
    try {
      const loggedIn = await verifyRef.current()
      if (loggedIn) {
        succeededRef.current()
        onOpenChange(false)
        return
      }
    } catch {
      // 读不到就按未登录继续
    }
    await start(environmentRef.current)
  }, [onOpenChange, start])

  const close = () => {
    cancelAttempt()
    onOpenChange(false)
  }

  const description =
    phase === 'sites'
      ? '登录后可以在这台电脑上使用 CodeBuddy 的内置模型。登录链接 1 分钟内有效，请在 1 分钟内完成。'
      : phase === 'generating'
        ? '正在生成登录链接…'
        : phase === 'waiting'
          ? `请在浏览器完成登录，登录完成后会自动更新。登录链接 1 分钟内有效，剩余 ${secondsLeft} 秒。`
          : `⚠ ${error || 'CodeBuddy 登录未完成，请重试'}`

  const footer =
    phase === 'waiting' ? (
      <Button variant="outline" size="lg" onClick={() => void openLinkInBrowser(authUrl)}>
        重新打开登录页面
      </Button>
    ) : phase === 'failed' ? (
      <Button variant="primary" size="lg" onClick={() => void regenerate()}>
        重新生成链接
      </Button>
    ) : undefined

  const busy = phase === 'generating' || phase === 'checking'

  return (
    <Modal
      open={open}
      onOpenChange={(next) => (next ? undefined : close())}
      variant="content"
      busy={busy}
      className="max-w-lg"
      title="登录 CodeBuddy"
      description={description}
      footer={footer}
    >
      {phase === 'sites' && <CodeBuddySiteOptions onChoose={(env) => void start(env)} />}
      {phase === 'generating' && (
        <p className="flex items-center gap-2 text-sm leading-6 text-foreground">
          <Loader2 size={16} className="animate-spin" />
          正在生成登录链接…
        </p>
      )}
      {phase === 'checking' && (
        <p className="flex items-center gap-2 text-sm leading-6 text-foreground">
          <Loader2 size={16} className="animate-spin" />
          正在确认登录状态…
        </p>
      )}
      {phase === 'failed' && <CodeBuddyLoginError error={error} errorDetail={errorDetail} />}
    </Modal>
  )
}
