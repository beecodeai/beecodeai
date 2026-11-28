/**
 * 电脑详情页的 CodeBuddy 登录 / 退出状态机（只服务本页）。
 *
 * 不抽共享 hook、不改模型选择器：模型选择器有自己的流程与文案。
 * 关键约束：
 * - 授权链接只有 1 分钟（CLI 的 control request 超时），倒计时到 0 先复核登录态，不直接判失败；
 * - 重新生成前先查登录态：authStart 会先 logout，已登录时再发起会清掉刚拿到的会话；
 * - 等待中关闭弹层必须取消尝试（authCancel），不留悬挂的 CLI 进程。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { v4 as uuidv4 } from 'uuid'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { CodeBuddyAuthEnvironment } from '@/lib/schemas/runtime-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { openLinkInBrowser } from '@/utils/open-link'

/** 只读账号的拒绝由全局只读弹窗说明，这里不再叠一个「登录失败」。 */
function isReadOnlyRejection(error: unknown): boolean {
  const code = isSdkError(error)
    ? error.code
    : typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : undefined
  return code === 'ReadOnlyAccount'
}

export type CodeBuddySheet =
  | 'none'
  | 'sites'
  | 'account'
  | 'generating'
  | 'waiting'
  | 'checking'
  | 'expired'
  | 'failed'
  | 'failed-detail'
  | 'logging-out'
  | 'logout-failed'

interface Options {
  computerId: number
  /** 详情页当前的登录态；老 daemon 不返回时为 undefined。 */
  login: RuntimeInfo['login']
  /** 登录/退出后刷新 runtimeInfo（详情页与账号行共用同一份 store）。 */
  onChanged: () => void
}

export function useCodeBuddyLogin({ computerId, login, onChanged }: Options) {
  const [sheet, setSheet] = useState<CodeBuddySheet>('none')
  const [linkExpiresAt, setLinkExpiresAt] = useState<number | null>(null)
  const [authUrl, setAuthUrl] = useState<string | null>(null)
  const [secondsLeft, setSecondsLeft] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [errorDetail, setErrorDetail] = useState<string | null>(null)

  const attemptRef = useRef<string | null>(null)
  const environmentRef = useRef<CodeBuddyAuthEnvironment>('internal')
  const stoppedRef = useRef(false)
  const pollingRef = useRef(false)

  const cancelAttempt = useCallback(() => {
    const attemptId = attemptRef.current
    attemptRef.current = null
    if (!attemptId) return
    const client = getClient()
    if (!client) return
    void client.codebuddy.authCancel({ computerId, attemptId }).catch(() => undefined)
  }, [computerId])

  useEffect(() => {
    stoppedRef.current = false
    return () => {
      stoppedRef.current = true
      cancelAttempt()
    }
  }, [cancelAttempt])

  /** 回读一次登录态：成功授权后 daemon 已经写好会话文件，runtimeInfo 是权威来源。 */
  const refreshLoginState = useCallback(async (): Promise<boolean> => {
    await useRuntimeInfoStore.getState().fetchRuntimeInfos(computerId, {
      force: true,
      view: 'manage',
    })
    const items = useRuntimeInfoStore.getState().itemsByComputerId[computerId] ?? []
    return items.find((item) => item.type === 'codebuddy')?.login?.state === 'logged-in'
  }, [computerId])

  const finishSuccess = useCallback(async () => {
    attemptRef.current = null
    setSheet('none')
    setLinkExpiresAt(null)
    setError(null)
    setErrorDetail(null)
    await refreshLoginState()
    onChanged()
    toast.success('CodeBuddy 已登录')
  }, [onChanged, refreshLoginState])

  const fail = useCallback((message: string | null, detail: string | null) => {
    attemptRef.current = null
    setLinkExpiresAt(null)
    setError(message ?? 'CodeBuddy 登录未完成，请重试')
    setErrorDetail(detail)
    setSheet('failed')
  }, [])

  /** 倒计时归零 / 离开后回来：先复核登录态，仍未登录才算过期。 */
  const verifyAfterDeadline = useCallback(async () => {
    attemptRef.current = null
    setSheet('checking')
    try {
      const loggedIn = await refreshLoginState()
      if (stoppedRef.current) return
      if (loggedIn) {
        await finishSuccess()
        return
      }
      setLinkExpiresAt(null)
      setSheet('expired')
    } catch (cause) {
      if (stoppedRef.current) return
      setLinkExpiresAt(null)
      setError(errorText(cause, 'CodeBuddy 登录未完成，请重试'))
      setErrorDetail(null)
      setSheet('failed')
    }
  }, [finishSuccess, refreshLoginState])

  // 倒计时：只在 waiting 时走秒；到 0 立刻进复核，不渲染「剩余 0 秒」的等待态。
  useEffect(() => {
    if (sheet !== 'waiting' || linkExpiresAt === null) return
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((linkExpiresAt - Date.now()) / 1000))
      setSecondsLeft(remaining)
      if (remaining <= 0) void verifyAfterDeadline()
    }
    tick()
    const timer = setInterval(tick, 1_000)
    return () => clearInterval(timer)
  }, [linkExpiresAt, sheet, verifyAfterDeadline])

  // 每秒查一次结果；成功/失败都落到终态，迟到的响应由 stoppedRef 丢弃。
  useEffect(() => {
    if (sheet !== 'waiting') return
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false

    const poll = async () => {
      if (pollingRef.current || cancelled) return
      pollingRef.current = true
      try {
        const client = getClient()
        const attemptId = attemptRef.current
        if (!client || !attemptId) return
        const result = await client.codebuddy.authStatus({ computerId, attemptId })
        if (cancelled || attemptRef.current !== attemptId) return
        if (result.status === 'succeeded') {
          await finishSuccess()
          return
        }
        if (result.status === 'failed' || result.status === 'expired') {
          fail(result.error ?? null, result.errorDetail ?? null)
          return
        }
        timer = setTimeout(() => void poll(), 1_000)
      } catch (cause) {
        if (cancelled) return
        if (isReadOnlyRejection(cause)) {
          // 与 authStart 分支一致：先取消本次尝试，再关弹层，不留悬挂的 CLI 进程。
          cancelAttempt()
          setSheet('none')
          setLinkExpiresAt(null)
          return
        }
        fail(errorText(cause, 'CodeBuddy 登录未完成，请重试'), null)
      } finally {
        pollingRef.current = false
      }
    }

    timer = setTimeout(() => void poll(), 1_000)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [cancelAttempt, computerId, fail, finishSuccess, sheet])

  const start = useCallback(
    async (environment: CodeBuddyAuthEnvironment) => {
      const client = getClient()
      if (!client) {
        fail('未连接服务器', null)
        return
      }
      environmentRef.current = environment
      const attemptId = uuidv4()
      attemptRef.current = attemptId
      setError(null)
      setErrorDetail(null)
      setLinkExpiresAt(null)
      setSheet('generating')
      try {
        const result = await client.codebuddy.authStart({ computerId, attemptId, environment })
        if (attemptRef.current !== attemptId) return
        setAuthUrl(result.authUrl)
        setLinkExpiresAt(result.linkExpiresAt)
        setSheet('waiting')
        await openLinkInBrowser(result.authUrl)
      } catch (cause) {
        if (attemptRef.current !== attemptId) return
        cancelAttempt()
        if (isReadOnlyRejection(cause)) {
          setSheet('none')
          setLinkExpiresAt(null)
          return
        }
        fail(errorText(cause, 'CodeBuddy 登录未完成，请重试'), null)
      }
    },
    [cancelAttempt, computerId, fail],
  )

  /** 重新生成前先复查登录态：已登录就不再发起（authStart 会先 logout）。 */
  const regenerate = useCallback(async () => {
    try {
      const loggedIn = await refreshLoginState()
      if (stoppedRef.current) return
      if (loggedIn) {
        await finishSuccess()
        return
      }
    } catch {
      // 读不到就按未登录继续；authStart 自己会给出失败原因。
    }
    await start(environmentRef.current)
  }, [finishSuccess, refreshLoginState, start])

  const logout = useCallback(async () => {
    const client = getClient()
    if (!client) {
      setSheet('logout-failed')
      return
    }
    setSheet('logging-out')
    try {
      const result = await client.codebuddy.authLogout({ computerId })
      if (stoppedRef.current) return
      if (!result.loggedOut) {
        setSheet('logout-failed')
        return
      }
      setSheet('none')
      await refreshLoginState()
      onChanged()
      toast.success('已退出 CodeBuddy 账号')
    } catch (cause) {
      if (stoppedRef.current) return
      if (isReadOnlyRejection(cause)) {
        setSheet('none')
        return
      }
      setSheet('logout-failed')
    }
  }, [computerId, onChanged, refreshLoginState])

  /** 等待中「重新打开登录页面」：只重开当前链接，不发起新尝试（新尝试会让旧链接失效）。 */
  const reopenLink = useCallback(() => {
    if (authUrl) void openLinkInBrowser(authUrl)
  }, [authUrl])

  const close = useCallback(() => {
    cancelAttempt()
    setLinkExpiresAt(null)
    setAuthUrl(null)
    setSheet('none')
  }, [cancelAttempt])

  return {
    sheet,
    secondsLeft,
    error,
    errorDetail,
    loggedIn: login?.state === 'logged-in',
    accountName: login?.accountName ?? null,
    openSites: () => setSheet('sites'),
    openAccount: () => setSheet('account'),
    chooseSite: (environment: CodeBuddyAuthEnvironment) => start(environment),
    openFailedDetail: () => setSheet('failed-detail'),
    regenerate: () => void regenerate(),
    reopenLink,
    logout: () => void logout(),
    close,
  }
}
