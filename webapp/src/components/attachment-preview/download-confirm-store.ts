import { create } from 'zustand'
import type { TextAttachmentInfo } from './types'

interface DownloadConfirmState {
  target: TextAttachmentInfo | null
  request: (target: TextAttachmentInfo) => void
  close: () => void
}

export const useDownloadConfirmStore = create<DownloadConfirmState>((set) => ({
  target: null,
  request: (target) => set({ target }),
  close: () => set({ target: null }),
}))
