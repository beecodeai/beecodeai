import { enqueueDownload } from '@/plugins/file-download'
import { getClient } from '@/services/agent-client'
import { isAttachmentUrl } from '@/utils/attachment-url'

export function canDownloadPreviewUrl(contentRef: string): boolean {
  return isAttachmentUrl(contentRef)
}

export async function downloadPreviewFile(contentRef: string, filename: string): Promise<void> {
  if (!isAttachmentUrl(contentRef)) throw new Error('不支持下载此附件地址')
  const client = getClient()
  if (!client) throw new Error('Server client is not ready')
  await enqueueDownload({
    url: client.attachment.downloadUrl(contentRef),
    filename,
  })
}
