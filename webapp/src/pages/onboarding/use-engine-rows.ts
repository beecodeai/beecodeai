/**
 * 首跑引擎列表：读当前电脑上的引擎（含安装中 / 不可用），电脑变化时重载。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Computer } from '@/lib/schemas/computers-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { type EngineRow, sortEngineRows, toEngineRow } from './engine-rows'

/**
 * 主机版首跑等待接入器接入的宽限：真机 enroll 约 1–3 秒，留余量。
 * 标准版没有接入器，传 0 关闭宽限，行为与原来一致。
 */
export const OFFLINE_GRACE_MS = 5_000

interface UseEngineRowsInput {
  computer: Computer | undefined
  computersLoaded: boolean
  /** 读引擎遇到 ComputerOffline 时保持加载态的上限；0 = 不启用。 */
  offlineGraceMs?: number
}

export function useEngineRows(input: UseEngineRowsInput) {
  const { computer, computersLoaded, offlineGraceMs = 0 } = input
  const [engines, setEngines] = useState<EngineRow[] | null>(null)
  const [enginesError, setEnginesError] = useState('')
  /** 请求在飞，或主机版宽限期内的等待。页面用它显示加载反馈。 */
  const [loading, setLoading] = useState(false)
  /** 宽限期过后仍未接入：显示中性态，不再当作错误。 */
  const [offline, setOffline] = useState(false)
  const hostOpenedRef = useRef<string | null>(null)
  const enginesComputerIdRef = useRef<number | null>(null)
  /** 宽限只用于首跑页自动读引擎这一次；手动重试或已超时后不再等。 */
  const graceUsedRef = useRef(false)
  const graceDeadlineRef = useRef(0)
  const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearGraceTimer = useCallback(() => {
    if (graceTimerRef.current !== null) {
      clearTimeout(graceTimerRef.current)
      graceTimerRef.current = null
    }
  }, [])

  useEffect(() => clearGraceTimer, [clearGraceTimer])

  const loadEngines = useCallback(
    async (target: Computer, options?: { grace?: boolean }) => {
      const client = getClient()
      if (!client) return
      if (enginesComputerIdRef.current !== target.id) {
        enginesComputerIdRef.current = target.id
        hostOpenedRef.current = null
        graceUsedRef.current = false
        graceDeadlineRef.current = 0
        clearGraceTimer()
      }
      const graceEnabled = offlineGraceMs > 0
      const grace = options?.grace === true && graceEnabled && !graceUsedRef.current
      setEngines(null)
      setEnginesError('')
      setOffline(false)
      setLoading(true)
      try {
        const info = await client.computer.runtimeInfo({ id: target.id, view: 'engines' })
        clearGraceTimer()
        graceUsedRef.current = true
        graceDeadlineRef.current = 0
        setEngines(
          sortEngineRows(
            info.items.filter((item) => item.included !== false).map((item) => toEngineRow(item)),
          ),
        )
        setLoading(false)
      } catch (error) {
        if (graceEnabled && isSdkError(error) && error.code === 'ComputerOffline') {
          // 主机版接入器还没接入：不是失败。宽限期内保持加载态等接入器接入，
          // 超时或手动重试后显示中性离线态；接入成功后 computer.updated 触发重读即进配置页。
          const now = Date.now()
          if (graceDeadlineRef.current === 0) graceDeadlineRef.current = now + offlineGraceMs
          const remaining = grace ? graceDeadlineRef.current - now : 0
          setEngines(null)
          if (remaining <= 0) {
            graceUsedRef.current = true
            setLoading(false)
            setOffline(true)
            return
          }
          setLoading(true)
          clearGraceTimer()
          graceTimerRef.current = setTimeout(() => {
            graceTimerRef.current = null
            graceUsedRef.current = true
            setLoading(false)
            setOffline(true)
          }, remaining)
          return
        }
        setEngines([])
        setEnginesError(errorText(error))
        setLoading(false)
      }
    },
    [clearGraceTimer, offlineGraceMs],
  )

  useEffect(() => {
    if (!computersLoaded) return
    if (!computer) {
      setEngines([])
      setEnginesError('')
      setLoading(false)
      setOffline(false)
      return
    }
    void loadEngines(computer, { grace: true })
  }, [computer, computersLoaded, loadEngines])

  return {
    engines,
    enginesError,
    enginesLoading: loading,
    enginesOffline: offline,
    setEngines,
    loadEngines,
    hostOpenedRef,
  }
}
