/**
 * FileDownload Capacitor plugin — Android DownloadManager bridge
 *
 * Provides reliable download for binary files (Office, zip, apk, etc.)
 * via Android's system DownloadManager, with notification bar progress,
 * resume support, and auto-open on completion.
 *
 * Web environment: falls back to window.open().
 */

import { isCapacitor } from '@/utils/platform'

export interface EnqueueDownloadOptions {
  /** Full HTTP URL to download */
  url: string
  /** Display filename for the download (shown in notification) */
  filename?: string
  /** Optional MIME type; if omitted, inferred from extension or server response */
  mimeType?: string
}

export interface DownloadResult {
  downloadId: number
  status: 'enqueued' | 'success' | 'failed'
  localUri?: string
  reason?: number
}

/** Plugin method signatures matching the Android implementation */
export interface FileDownloadPlugin {
  enqueueDownload(opts: EnqueueDownloadOptions): Promise<DownloadResult>
}

/**
 * Enqueue a file for download via Android DownloadManager.
 * On non-Capacitor (web) environments, falls back to window.open().
 */
export async function enqueueDownload(opts: EnqueueDownloadOptions): Promise<DownloadResult> {
  if (isCapacitor()) {
    const { registerPlugin } = await import('@capacitor/core')
    const FileDownloadNative = registerPlugin<FileDownloadPlugin>('FileDownload')
    return await FileDownloadNative.enqueueDownload(opts)
  }
  // Web fallback: open in new tab for browser download
  const dlUrl = new URL(opts.url)
  if (!dlUrl.searchParams.has('download')) {
    dlUrl.searchParams.set('download', '1')
  }
  window.open(dlUrl.toString(), '_blank', 'noopener,noreferrer')
  return { downloadId: -1, status: 'enqueued' }
}

/**
 * Extract the display filename from a daemon attachment URL.
 * Priority: ?name= query parameter > path basename > 'download'
 */
export function extractFilename(url: string): string {
  try {
    const parsed = new URL(url)
    const nameParam = parsed.searchParams.get('name')
    if (nameParam) return nameParam
    const pathname = parsed.pathname
    const basename = pathname.substring(pathname.lastIndexOf('/') + 1)
    if (basename) return basename
  } catch {
    // Not a valid URL, try to extract from raw string
  }
  return 'download'
}
