import { enqueueDownload } from '@/plugins/file-download'
import { getClient } from '@/services/agent-client'
import { fileResourceKind, isFileResourceUrl } from '@/utils/file-resource-url'

export function canDownloadPreviewUrl(contentRef: string): boolean {
  return isFileResourceUrl(contentRef)
}

export async function downloadPreviewFile(contentRef: string, filename: string): Promise<void> {
  const kind = fileResourceKind(contentRef)
  if (!kind) throw new Error('不支持下载此文件地址')
  const client = getClient()
  if (!client) throw new Error('Server client is not ready')
  await enqueueDownload({
    url: client[kind].downloadUrl(contentRef),
    filename,
  })
}
