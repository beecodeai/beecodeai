import { create } from 'zustand'
import type { SdkError } from '@/lib/sdk'

/**
 * 只读演示账号的全局提示弹窗状态。
 *
 * 触发点是 HttpClient 的错误解析（唯一出口）：服务端拒绝写操作时返回 ReadOnlyAccount，
 * 这里只负责把二维码 URL 取出来并打开弹窗。界面本身不做只读判断，避免两套规则漂移。
 */
interface ReadOnlyNoticeState {
  open: boolean
  qrImageUrl: string | null
  show: (error: SdkError) => void
  close: () => void
}

function qrFromError(error: SdkError): string | null {
  const data = error.data as { qrImageUrl?: unknown } | undefined
  return typeof data?.qrImageUrl === 'string' && data.qrImageUrl ? data.qrImageUrl : null
}

export const useReadOnlyNoticeStore = create<ReadOnlyNoticeState>()((set) => ({
  open: false,
  qrImageUrl: null,
  show: (error) => set({ open: true, qrImageUrl: qrFromError(error) }),
  close: () => set({ open: false }),
}))
