import { create } from 'zustand'

interface UserCardState {
  userId: number | null
  open: (userId: number) => void
  close: () => void
}

/** App 级单例：点 @用户 或用户姓名都汇到这里打开用户名片。 */
export const useUserCardStore = create<UserCardState>((set) => ({
  userId: null,
  open: (userId) => set({ userId }),
  close: () => set({ userId: null }),
}))
