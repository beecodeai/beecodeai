import { create } from 'zustand'

/** 系统分享带来的单个条目（原生只给元数据，File 在任务页读取）。 */
export interface SharedItem {
  uri: string
  name: string
  mimeType: string | null
  sizeBytes: number | null
}

export interface PendingTaskShare {
  /** 分享 id：同一个分享只消费一次。 */
  id: string
  taskId: number
  text: string
  items: SharedItem[]
}

/**
 * 分享面板 → 任务详情的交接区。
 *
 * 面板只写这里（不读文件、不上传）；任务详情按 taskId 取走，取走即清空，
 * 避免同一个分享被重复追加。version 让「分享到当前正在看的任务」也能触发消费
 * ——那种情况路由不变，详情组件不会重新挂载。
 */
interface ShareTargetState {
  pending: PendingTaskShare | null
  version: number
  handOff: (share: PendingTaskShare) => void
  take: (taskId: number) => PendingTaskShare | null
}

export const useShareTargetStore = create<ShareTargetState>()((set, get) => ({
  pending: null,
  version: 0,
  handOff: (share) => set((state) => ({ pending: share, version: state.version + 1 })),
  take: (taskId) => {
    const pending = get().pending
    if (!pending || pending.taskId !== taskId) return null
    set({ pending: null })
    return pending
  },
}))

export function handOffTaskShare(share: PendingTaskShare): void {
  useShareTargetStore.getState().handOff(share)
}

export function takeTaskShare(taskId: number): PendingTaskShare | null {
  return useShareTargetStore.getState().take(taskId)
}
