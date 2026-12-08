import { useCallback, useEffect, useRef } from 'react'
import { localRuntime } from '@/services/local-runtime'

/**
 * 「解除后台进程限制」的开关动作。
 *
 * 写系统设置必须借 shell 身份：无线调试已连上时直接执行；没连上先拉起设备控制
 * （未配对走配对，配对过只是没开无线调试），连上后自动把这次切换补上，用户不用再点一次。
 */
export function usePhantomGuard(options: {
  /** 现在能否直接写：无线调试已连接。 */
  writable: boolean
  /** 拉起设备控制（配对 / 打开无线调试）；由页面接现有的弹层。 */
  onNeedChannel: () => void
  /** 页面的动作包装：负责 busy 和错误提示。 */
  run: (action: () => Promise<void>) => void
}) {
  const { writable, onNeedChannel, run } = options
  /** 等通道期间记下用户想切到哪：连上后先执行它，而不是让用户重按。 */
  const pending = useRef<boolean | null>(null)

  const apply = useCallback(
    (enabled: boolean) => {
      run(async () => {
        await localRuntime.setPhantomGuard(enabled)
      })
    },
    [run],
  )

  /** 用户放弃这次引导：清掉待执行，避免之后通道因别的原因连上时替他切换。 */
  const cancel = useCallback(() => {
    pending.current = null
  }, [])

  const toggle = useCallback(
    (enabled: boolean) => {
      if (writable) {
        apply(enabled)
        return
      }
      pending.current = enabled
      onNeedChannel()
    },
    [apply, onNeedChannel, writable],
  )

  useEffect(() => {
    if (!writable || pending.current === null) return
    const enabled = pending.current
    pending.current = null
    apply(enabled)
  }, [apply, writable])

  return { toggle, cancel }
}
