import { Capacitor, registerPlugin } from '@capacitor/core'
import type { SharedItem } from '@/services/share-target-store'

/** 原生分享载荷：插件只给元数据，不复制、不读取内容。 */
export interface SharePayload {
  id: string
  receivedAt: number
  text: string | null
  subject: string | null
  items: SharedItem[]
}

interface ShareTargetPlugin {
  getPendingShare: () => Promise<{ share: SharePayload | null }>
  clearPendingShare: (options: { id: string }) => Promise<void>
  addListener: (
    eventName: 'shareReceived',
    listener: (payload: SharePayload) => void,
  ) => Promise<{ remove: () => Promise<void> }>
}

const ShareTarget = registerPlugin<ShareTargetPlugin>('ShareTarget')

export function isShareTargetAvailable(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

export async function getPendingShare(): Promise<SharePayload | null> {
  if (!isShareTargetAvailable()) return null
  const { share } = await ShareTarget.getPendingShare()
  return share
}

export async function clearPendingShare(id: string): Promise<void> {
  if (!isShareTargetAvailable()) return
  await ShareTarget.clearPendingShare({ id })
}

export async function addShareReceivedListener(
  listener: (payload: SharePayload) => void,
): Promise<{ remove: () => Promise<void> } | null> {
  if (!isShareTargetAvailable()) return null
  return ShareTarget.addListener('shareReceived', listener)
}

/**
 * 把 content:// 读成可上传的 File。
 *
 * WebView 里必须先整段读进内存再构造 File（现有大文件上传同样以 File 为单位）。
 * 读不到时抛原始错误，由调用方提示「无法读取」并让用户重新分享。
 */
export async function readSharedItem(item: SharedItem): Promise<File> {
  const response = await fetch(Capacitor.convertFileSrc(item.uri))
  if (!response.ok) throw new Error(`读取失败（HTTP ${response.status}）`)
  const blob = await response.blob()
  return new File([blob], item.name, {
    type: item.mimeType ?? blob.type ?? 'application/octet-stream',
  })
}
