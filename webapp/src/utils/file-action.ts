/**
 * 文件链接按「存储扩展名」分类的唯一判据。
 *
 * 点击分流（下载 / 选择 / 预览）与 openAttachment 的下载通道共用这一份，避免多处清单漂移。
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

/** 需要在「预览 / 下载」之间选择的文件扩展名（当前仅 PDF：由内置 PDF 查看器承载）。 */
export const CHOICE_EXTENSIONS = ['.pdf']

export type FileActionKind = 'download' | 'choice' | 'preview'

function extensionOf(filename: string): string {
  const lower = filename.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot >= 0 ? lower.slice(dot) : ''
}

/** 按存储扩展名判断点击入口：download / choice / preview。 */
export function fileActionKind(filename: string): FileActionKind {
  const extension = extensionOf(filename)
  if (DOWNLOAD_EXTENSIONS.includes(extension)) return 'download'
  if (CHOICE_EXTENSIONS.includes(extension)) return 'choice'
  return 'preview'
}
