import { useMemo } from 'react'
import { useAppRuntime } from '@/app/app-controller'
import type { Computer } from '@/lib/schemas/computers-api'
import { filterMyComputers, pickDefaultComputer } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'

export interface MyComputers {
  /** 当前用户名下、未软删的电脑。 */
  computers: Computer[]
  /** 电脑列表是否已至少取回一次；未取回前不要显示「没有电脑」空态，避免闪烁。 */
  loaded: boolean
  loading: boolean
  error: string | null
  /** 进入页面时的默认电脑：最近活跃优先，其次最近创建。 */
  defaultComputer: Computer | null
}

/**
 * 个人视角的电脑集合：ownerUserId 命中当前用户且未软删。
 * 当前用户 id 未就绪时返回空集合，不把无主/他人机器当成「我的」。
 */
export function useMyComputers(): MyComputers {
  const userId = useAppRuntime().user?.id ?? null
  const computers = useComputerStore((state) => state.computers)
  const loaded = useComputerStore((state) => state.loaded)
  const loading = useComputerStore((state) => state.loading)
  const error = useComputerStore((state) => state.error)

  return useMemo(() => {
    const mine = filterMyComputers(computers, userId)
    return { computers: mine, loaded, loading, error, defaultComputer: pickDefaultComputer(mine) }
  }, [computers, userId, loaded, loading, error])
}
