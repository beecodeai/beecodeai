/**
 * 电脑详情页的 Google Antigravity 登录 / 退出状态机（只服务本页）。
 *
 * 登录表单由 AntigravityLoginModal 自己管理；这里管账号行打开哪个弹层、
 * 退出登录，以及登录/退出后刷新 runtimeInfo。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import { isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

/** 只读账号的拒绝由全局只读弹窗说明，这里不再叠一个「登录失败」。 */
function isReadOnlyRejection(error: unknown): boolean {
  const code = isSdkError(error)
    ? error.code
    : typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : undefined
  return code === 'ReadOnlyAccount'
}

export type AntigravitySheet = 'none' | 'login' | 'account' | 'logging-out' | 'logout-failed'

interface Options {
  computerId: number
  /** 详情页当前的登录态；老 daemon 不返回时为 undefined。 */
  login: RuntimeInfo['login']
  /** 登录/退出后刷新 runtimeInfo（详情页与账号行共用同一份 store）。 */
  onChanged: () => void
}

export function useAntigravityLogin({ computerId, login, onChanged }: Options) {
  const [sheet, setSheet] = useState<AntigravitySheet>('none')
  const stoppedRef = useRef(false)

  useEffect(() => {
    stoppedRef.current = false
    return () => {
      stoppedRef.current = true
    }
  }, [])

  const refreshLoginState = useCallback(async (): Promise<boolean> => {
    await useRuntimeInfoStore.getState().fetchRuntimeInfos(computerId, {
      force: true,
      view: 'manage',
    })
    const items = useRuntimeInfoStore.getState().itemsByComputerId[computerId] ?? []
    return items.find((item) => item.type === 'antigravity')?.login?.state === 'logged-in'
  }, [computerId])

  const loginSucceeded = useCallback(async () => {
    setSheet('none')
    await refreshLoginState()
    if (stoppedRef.current) return
    onChanged()
    toast.success('Google Antigravity 已登录')
  }, [onChanged, refreshLoginState])

  const logout = useCallback(async () => {
    const client = getClient()
    if (!client) {
      setSheet('logout-failed')
      return
    }
    setSheet('logging-out')
    try {
      const result = await client.antigravity.authLogout({ computerId })
      if (stoppedRef.current) return
      if (!result.loggedOut) {
        setSheet('logout-failed')
        return
      }
      setSheet('none')
      await refreshLoginState()
      if (stoppedRef.current) return
      onChanged()
      toast.success('已退出 Google Antigravity 账号')
    } catch (cause) {
      if (stoppedRef.current) return
      if (isReadOnlyRejection(cause)) {
        setSheet('none')
        return
      }
      setSheet('logout-failed')
    }
  }, [computerId, onChanged, refreshLoginState])

  return {
    sheet,
    loggedIn: login?.state === 'logged-in',
    accountName: login?.accountName ?? null,
    openLogin: () => setSheet('login'),
    openAccount: () => setSheet('account'),
    loginSucceeded: () => void loginSucceeded(),
    logout: () => void logout(),
    close: () => setSheet('none'),
  }
}
