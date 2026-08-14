/** Capacitor bridge for downloads that cannot be represented as browser GET URLs. */

import { isCapacitor } from '@/utils/platform'

export interface EnqueueDownloadOptions {
  url: string
  filename?: string
  mimeType?: string
}

export interface DownloadAttachmentOptions {
  /** Fixed POST /api/attachment/download endpoint. */
  url: string
  taskId: string
  attachmentRef: string
  filename?: string
}

export interface DownloadResult {
  downloadId: number
  status: 'enqueued' | 'success' | 'failed'
  localUri?: string
  reason?: number
}

export interface FileDownloadPlugin {
  enqueueDownload(opts: EnqueueDownloadOptions): Promise<DownloadResult>
  downloadAttachment(opts: DownloadAttachmentOptions): Promise<DownloadResult>
}

/** Existing GET-only path retained only for ordinary external URLs. */
export async function enqueueDownload(opts: EnqueueDownloadOptions): Promise<DownloadResult> {
  if (isCapacitor()) {
    const { registerPlugin } = await import('@capacitor/core')
    return await registerPlugin<FileDownloadPlugin>('FileDownload').enqueueDownload(opts)
  }
  const url = new URL(opts.url)
  if (!url.searchParams.has('download')) url.searchParams.set('download', '1')
  window.open(url.toString(), '_blank', 'noopener,noreferrer')
  return { downloadId: -1, status: 'enqueued' }
}

export async function downloadAttachmentNative(
  opts: DownloadAttachmentOptions,
): Promise<DownloadResult> {
  if (!isCapacitor()) throw new Error('Native attachment download is unavailable')
  const { registerPlugin } = await import('@capacitor/core')
  return await registerPlugin<FileDownloadPlugin>('FileDownload').downloadAttachment(opts)
}

export function extractFilename(url: string): string {
  try {
    const parsed = new URL(url)
    const name = parsed.searchParams.get('name')
    if (name) return name
    const pathname = parsed.pathname
    const basename = pathname.substring(pathname.lastIndexOf('/') + 1)
    if (basename) return basename
  } catch {
    // Keep the stable fallback for malformed external URLs.
  }
  return 'download'
}
