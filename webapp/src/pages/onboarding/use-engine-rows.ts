/**
 * 首跑引擎列表：读当前电脑上的引擎（含安装中 / 不可用），电脑变化时重载。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Computer } from '@/lib/schemas/computers-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { type EngineRow, sortEngineRows, toEngineRow } from './engine-rows'

export function useEngineRows(input: { computer: Computer | undefined; computersLoaded: boolean }) {
  const { computer, computersLoaded } = input
  const [engines, setEngines] = useState<EngineRow[] | null>(null)
  const [enginesError, setEnginesError] = useState('')
  const hostOpenedRef = useRef<string | null>(null)
  const enginesComputerIdRef = useRef<number | null>(null)

  const loadEngines = useCallback(async (target: Computer) => {
    const client = getClient()
    if (!client) return
    if (enginesComputerIdRef.current !== target.id) {
      enginesComputerIdRef.current = target.id
      hostOpenedRef.current = null
    }
    setEngines(null)
    setEnginesError('')
    try {
      const info = await client.computer.runtimeInfo({ id: target.id, view: 'engines' })
      setEngines(
        sortEngineRows(
          info.items.filter((item) => item.included !== false).map((item) => toEngineRow(item)),
        ),
      )
    } catch (error) {
      setEngines([])
      setEnginesError(errorText(error))
    }
  }, [])

  useEffect(() => {
    if (!computersLoaded) return
    if (!computer) {
      setEngines([])
      setEnginesError('')
      return
    }
    void loadEngines(computer)
  }, [computer, computersLoaded, loadEngines])

  return { engines, enginesError, setEngines, loadEngines, hostOpenedRef }
}
