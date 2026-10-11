/**
 * 文件链接按「存储扩展名」分类的唯一判据。
 *
 * 点击分流（下载 / 预览）与 openAttachment 的下载通道共用这一份，避免多处清单漂移。
 */

/** 只能下载、不能 App 内预览的文件扩展名（走系统 DownloadManager）。 */
export const DOWNLOAD_EXTENSIONS = [
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.zip',
  '.rar',
  '.7z',
  '.tar',
  '.gz',
  '.apk',
  '.dmg',
  '.exe',
  '.msi',
]

export type FileActionKind = 'download' | 'preview'

function extensionOf(filename: string): string {
  const lower = filename.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 ? lower.slice(dot) : ''
}

/** 按存储扩展名判断点击入口：download（下载类）/ preview（其余全部进 App 内预览）。 */
export function fileActionKind(filename: string): FileActionKind {
  const extension = extensionOf(filename)
  if (DOWNLOAD_EXTENSIONS.includes(extension)) return 'download'
  return 'preview'
}
