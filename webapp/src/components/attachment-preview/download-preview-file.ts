import { enqueueDownload } from '@/plugins/file-download'
import { fileResourceKind, getFileResourceUrl, isFileResourceUrl } from '@/utils/file-resource-url'

export function canDownloadPreviewUrl(contentRef: string): boolean {
  return isFileResourceUrl(contentRef)
}

export async function downloadPreviewFile(contentRef: string, filename?: string): Promise<void> {
  if (!fileResourceKind(contentRef)) throw new Error('不支持下载此文件地址')
  const url = await getFileResourceUrl(contentRef, { filename, download: true })
  if (isFileResourceUrl(url)) throw new Error('Server client is not ready')
  await enqueueDownload({
    url,
    filename,
  })
}
