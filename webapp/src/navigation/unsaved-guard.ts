import { useCallback, useEffect, useRef, useState } from 'react'
import { isTauri } from '@/utils/platform'

type Guard = { isDirty: () => boolean }
type Confirm = () => Promise<boolean>

let activeGuard: Guard | null = null
let activeConfirm: Confirm | null = null

/** 页面注册「有未保存改动」守卫；返回注销函数。 */
export function registerUnsavedGuard(guard: Guard, confirm: Confirm): () => void {
  activeGuard = guard
  activeConfirm = confirm
  return () => {
    if (activeGuard === guard) activeGuard = null
    if (activeConfirm === confirm) activeConfirm = null
  }
}

/** 供 Tab / 菜单等路由跳转入口调用：无改动放行；有改动则弹确认，返回是否继续。 */
export async function confirmLeaveIfDirty(): Promise<boolean> {
  if (!activeGuard?.isDirty()) return true
  if (!activeConfirm) return true
  return activeConfirm()
}

/**
 * 页面守卫：
 * - 注册 dirty 状态，供返回按钮 / Tab / 菜单查询；
 * - 拦截 Android 硬件返回 / 手势 / 浏览器返回：dirty 时压一个同 URL 哨兵项，
 *   返回先弹回哨兵（路由不变），确认后再真正后退；
 * - leave 回调是「无哨兵时如何离开本页」，通常是 navigate(-1)。
 */
export function useUnsavedChanges(dirty: boolean, leave: () => void) {
  const [open, setOpen] = useState(false)
  const resolverRef = useRef<((value: boolean) => void) | null>(null)
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const leaveRef = useRef(leave)
  leaveRef.current = leave
  const bypassRef = useRef(false)

  const ask = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        resolverRef.current?.(false)
        resolverRef.current = resolve
        setOpen(true)
      }),
    [],
  )

  const finishLeave = useCallback(() => {
    if (window.history.state && window.history.state.__unsavedGuard) {
      bypassRef.current = true
      window.history.go(-2)
    } else {
      leaveRef.current()
    }
  }, [])

  const requestLeave = useCallback(async () => {
    if (!dirtyRef.current) {
      leaveRef.current()
      return
    }
    if (await ask()) finishLeave()
  }, [ask, finishLeave])

  /**
   * 保存成功后的主动离开：守卫压过同 URL 哨兵项时先退掉它，
   * 等回到表单页自身的历史项再执行 go。否则 go 里的 replace 只会替换哨兵，
   * 表单页留在下面——例如创建任务成功后，系统返回又回到创建页。
   */
  const leaveAfterSave = useCallback((go: () => void) => {
    if (!window.history.state?.__unsavedGuard) {
      go()
      return
    }
    bypassRef.current = true
    window.addEventListener(
      'popstate',
      () => {
        go()
        bypassRef.current = false
      },
      { once: true },
    )
    window.history.back()
  }, [])

  useEffect(() => registerUnsavedGuard({ isDirty: () => dirtyRef.current }, ask), [ask])

  useEffect(() => {
    // 桌面（Tauri MemoryRouter）没有浏览器/硬件返回：哨兵 pushState/go(-2) 退的是
    // webview 真实历史，不是 MemoryRouter。显式「返回」按钮与切 Tab 仍走
    // requestLeave/confirmLeaveIfDirty 弹确认，这里只需在桌面跳过哨兵。
    if (isTauri()) return
    if (!dirty) return
    bypassRef.current = false
    window.history.pushState({ __unsavedGuard: true }, '', window.location.href)
    const onPop = () => {
      if (bypassRef.current || !dirtyRef.current) return
      window.history.pushState({ __unsavedGuard: true }, '', window.location.href)
      void ask().then((ok) => {
        if (ok) finishLeave()
      })
    }
    window.addEventListener('popstate', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      // dirty 变 false（保存成功）时清掉哨兵项，避免多一次返回。
      if (window.history.state && window.history.state.__unsavedGuard) {
        bypassRef.current = true
        window.history.back()
      }
    }
  }, [dirty, ask, finishLeave])

  const resolve = (value: boolean) => {
    setOpen(false)
    const resolver = resolverRef.current
    resolverRef.current = null
    resolver?.(value)
  }

  return {
    confirmOpen: open,
    confirmLeave: () => resolve(true),
    cancelLeave: () => resolve(false),
    requestLeave,
    leaveAfterSave,
  }
}
