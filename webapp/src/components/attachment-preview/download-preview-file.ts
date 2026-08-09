import { enqueueDownload, extractFilename } from '@/plugins/file-download'

export function canDownloadPreviewUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

function resolveDownloadFilename(url: string, filename?: string): string {
  const candidate = filename?.trim()
  if (candidate && candidate !== '预览' && candidate !== '图片预览') {
    return candidate.split(/[\\/]/).pop() || extractFilename(url)
  }
  return extractFilename(url)
}

export async function downloadPreviewFile(url: string, filename?: string): Promise<void> {
  if (!canDownloadPreviewUrl(url)) throw new Error('不支持下载此图片地址')
  const downloadUrl = new URL(url)
  downloadUrl.searchParams.set('download', '1')
  await enqueueDownload({
    url: downloadUrl.toString(),
    filename: resolveDownloadFilename(url, filename),
  })
}
