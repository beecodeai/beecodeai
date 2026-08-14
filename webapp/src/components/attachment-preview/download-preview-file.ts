import { downloadAttachmentNative } from '@/plugins/file-download'
import { getClient } from '@/services/agent-client'
import { isAttachmentUrl } from '@/utils/attachment-url'
import { isCapacitor } from '@/utils/platform'

export function canDownloadPreviewUrl(contentRef: string): boolean {
  return isAttachmentUrl(contentRef)
}

export async function downloadPreviewFile(taskId: string, contentRef: string): Promise<void> {
  if (!taskId) throw new Error('缺少 Task 上下文，无法下载附件')
  if (!isAttachmentUrl(contentRef)) throw new Error('不支持下载此附件地址')
  const client = getClient()
  if (!client) throw new Error('Server client is not ready')
  if (isCapacitor()) {
    await downloadAttachmentNative({
      url: client.attachment.downloadEndpoint(),
      taskId,
      attachmentRef: contentRef,
    })
    return
  }
  const result = await client.attachment.read(taskId, contentRef)
  const objectUrl = URL.createObjectURL(result.blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = objectUrl
    anchor.download = result.filename
    anchor.click()
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}
