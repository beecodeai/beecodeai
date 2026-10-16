/**
 * 文件链接按「存储扩展名」分类。
 *
 * 两个判据分开：
 * - fileActionKind：点击入口分流（可应用内预览 / 下载）；
 * - requiresDownloadChannel：openAttachment 在无预览宿主时的系统下载通道判据。
 */

/** 应用内可预览的表格 / Office 格式（与 Server 返回的 MIME 对应）。 */
const IN_APP_OFFICE_EXTENSIONS = [
  '.xlsx',
  '.xls',
  '.ods',
  '.xlsb',
  '.xlsm',
  '.docx',
  '.doc',
  '.pptx',
]

/** 通用 WebView 打不开、需走系统下载的扩展名（含全部表格/Office 与压缩包/安装包；仅用于无预览宿主时的下载通道）。 */
export const DOWNLOAD_EXTENSIONS = [
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ods',
  '.xlsb',
  '.xlsm',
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

/** 点击入口分流：可应用内预览 → preview；否则按下载清单 → download；其余 → preview。 */
export function fileActionKind(filename: string): FileActionKind {
  const extension = extensionOf(filename)
  if (IN_APP_OFFICE_EXTENSIONS.includes(extension)) return 'preview'
  if (DOWNLOAD_EXTENSIONS.includes(extension)) return 'download'
  return 'preview'
}

/** 通用下载通道判据：无专用查看器时是否走系统下载（与点击分流分开）。 */
export function requiresDownloadChannel(filename: string): boolean {
  return DOWNLOAD_EXTENSIONS.includes(extensionOf(filename))
}
