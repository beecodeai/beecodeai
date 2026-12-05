/**
 * Cross-platform attachment download entry point.
 *
 * Provides reliable download for binary files (Office, zip, apk, etc.)
 * via Android's system DownloadManager, with notification bar progress,
 * resume support, and a saved-location message on completion.
 *
 * - Android: native DownloadManager bridge, saved to the public Download folder.
 * - iOS: Capacitor FileTransfer, saved to the app Documents folder exposed in Files.
 * - Web: browser download via a hidden <a download>.
 */

import { Capacitor, registerPlugin } from '@capacitor/core'
import { toast } from 'sonner'
import { APP_ENV, deploymentDisplayName } from '@/constants/env'
import { tauriInvoke } from '@/services/tauri-invoke'
import { isCapacitor, isTauri } from '@/utils/platform'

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
  status: 'enqueued' | 'success' | 'failed' | 'canceled'
  localUri?: string
  reason?: number
}

export interface SaveLocalFileResult {
  status: string
  uri?: string
  /** 实际落盘文件名（同名冲突时 MediaStore 会自动加 (n)）。 */
  filename?: string
}

/** Plugin method signatures matching the Android implementation */
export interface FileDownloadPlugin {
  enqueueDownload(opts: EnqueueDownloadOptions): Promise<DownloadResult>
  saveLocalFile(opts: {
    text?: string
    base64?: string
    filename: string
    mimeType?: string
  }): Promise<SaveLocalFileResult>
  openSavedFile(opts: { uri: string; mimeType?: string }): Promise<void>
  shareSavedFile(opts: { uri: string; mimeType?: string }): Promise<void>
}

const IOS_DOWNLOAD_LOCATION = `文件 > 在我的 iPhone/iPad 上 > ${deploymentDisplayName(APP_ENV)}`
const MAX_IOS_FILENAME_BYTES = 240
const pendingIosFilenames = new Set<string>()

/** Android 8/9 写公共「下载」目录需要存储权限；被拒时给一句用户能照做的提示。 */
const STORAGE_PERMISSION_MESSAGE = '下载需要存储权限，请在系统设置中允许后重试'

/** 原生以 code=PERMISSION_DENIED 表示用户没有授予存储权限。 */
function isStoragePermissionDenied(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null) return false
  return (cause as { code?: unknown }).code === 'PERMISSION_DENIED'
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length
}

function truncateUtf8(value: string, maxBytes: number): string {
  let result = ''
  for (const character of value) {
    if (utf8Length(result + character) > maxBytes) break
    result += character
  }
  return result
}

function splitFilename(filename: string): { stem: string; extension: string } {
  const lastDot = filename.lastIndexOf('.')
  if (lastDot <= 0) return { stem: filename, extension: '' }
  return { stem: filename.slice(0, lastDot), extension: filename.slice(lastDot) }
}

/** Make an untrusted display name safe as one iOS Documents path component. */
export function sanitizeFilename(filename: string | undefined): string {
  const normalized = (filename ?? '').normalize('NFC')
  const cleaned = Array.from(normalized, (character) => {
    const codePoint = character.codePointAt(0) ?? 0
    return character === '/' ||
      character === '\\' ||
      character === ':' ||
      codePoint <= 31 ||
      codePoint === 127
      ? '_'
      : character
  })
    .join('')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  const safeName = cleaned === '' || cleaned === '.' || cleaned === '..' ? 'download' : cleaned
  if (utf8Length(safeName) <= MAX_IOS_FILENAME_BYTES) return safeName

  const { stem, extension } = splitFilename(safeName)
  const safeExtension =
    utf8Length(extension) < MAX_IOS_FILENAME_BYTES / 2 ? extension : truncateUtf8(extension, 32)
  const maxStemBytes = Math.max(1, MAX_IOS_FILENAME_BYTES - utf8Length(safeExtension))
  return `${truncateUtf8(stem, maxStemBytes)}${safeExtension}`
}

function filenameWithCounter(filename: string, counter: number): string {
  if (counter === 0) return filename
  const { stem, extension } = splitFilename(filename)
  const suffix = ` (${counter})`
  const maxStemBytes = Math.max(
    1,
    MAX_IOS_FILENAME_BYTES - utf8Length(extension) - utf8Length(suffix),
  )
  return `${truncateUtf8(stem, maxStemBytes)}${suffix}${extension}`
}

async function enqueueIosDownload(opts: EnqueueDownloadOptions): Promise<DownloadResult> {
  const requestedFilename = sanitizeFilename(opts.filename ?? extractFilename(opts.url))
  let filename = requestedFilename
  let reservedFilename: string | undefined
  try {
    const [{ FileTransfer }, { Directory, Filesystem }] = await Promise.all([
      import('@capacitor/file-transfer'),
      import('@capacitor/filesystem'),
    ])
    const existing = await Filesystem.readdir({ directory: Directory.Documents, path: '' })
    const occupiedNames = new Set(existing.files.map((file) => file.name.toLocaleLowerCase()))
    for (const pending of pendingIosFilenames) occupiedNames.add(pending.toLocaleLowerCase())

    let counter = 0
    while (occupiedNames.has(filename.toLocaleLowerCase())) {
      counter += 1
      filename = filenameWithCounter(requestedFilename, counter)
    }
    pendingIosFilenames.add(filename)
    reservedFilename = filename

    const destination = await Filesystem.getUri({
      directory: Directory.Documents,
      path: filename,
    })
    const result = await FileTransfer.downloadFile({
      url: opts.url,
      path: destination.uri,
      progress: true,
    })
    toast.success(`已保存到 ${IOS_DOWNLOAD_LOCATION}`, { description: filename })
    return { downloadId: -1, status: 'success', localUri: result.path }
  } catch (cause) {
    const error = cause instanceof Error ? cause : new Error(String(cause))
    console.error(error, '[file-download] iOS download failed')
    toast.error('下载失败', { description: filename })
    return { downloadId: -1, status: 'failed' }
  } finally {
    if (reservedFilename !== undefined) pendingIosFilenames.delete(reservedFilename)
  }
}

let fileDownloadPlugin: FileDownloadPlugin | null = null

/**
 * 懒加载并缓存 FileDownload 原生插件。
 * registerPlugin 只能调用一次，重复调用会触发 Capacitor 告警；同时不能把插件 proxy
 * 作为 Promise 的 resolve 值返回——它的 `then` 会被 Promise 误判为 thenable 并抛
 * “FileDownload.then() is not implemented”。
 */
function getFileDownloadPlugin(): FileDownloadPlugin {
  if (!fileDownloadPlugin) {
    fileDownloadPlugin = registerPlugin<FileDownloadPlugin>('FileDownload')
  }
  return fileDownloadPlugin
}

/** 清空插件缓存；测试隔离模块单例状态用。 */
export function resetFileDownloadPluginForTests(): void {
  fileDownloadPlugin = null
}

/**
 * Download using the canonical implementation for the current platform.
 */
export async function enqueueDownload(opts: EnqueueDownloadOptions): Promise<DownloadResult> {
  if (isCapacitor()) {
    if (Capacitor.getPlatform() === 'ios') return enqueueIosDownload(opts)
    // Android 的 DownloadManager 会把 destDir + filename 拼成 file URI 再取 canonical 校验：
    // 带 `..` 的名字在 Android 15 实测会被拒（下载失败），在 Android 8/9 应用持有存储权限时
    // 会被系统照办、写到「下载」目录之外。与 iOS / 保存路径共用同一个消毒函数，收成单段名。
    try {
      return await getFileDownloadPlugin().enqueueDownload({
        ...opts,
        filename: sanitizeFilename(opts.filename ?? extractFilename(opts.url)),
      })
    } catch (cause) {
      // Android 8/9 首次下载会弹系统存储权限框；被拒时与 iOS 失败一样在模块内提示一次并返回
      // failed，避免调用方用「下载失败，请稍后重试」盖掉真实原因。其它错误照旧抛给调用方。
      if (!isStoragePermissionDenied(cause)) throw cause
      toast.error(STORAGE_PERMISSION_MESSAGE)
      return { downloadId: -1, status: 'failed' }
    }
  }
  if (isTauri()) {
    const filename = opts.filename ?? extractFilename(opts.url)
    try {
      const savedPath = await tauriInvoke<string | null>('download_file', {
        url: opts.url,
        filename,
      })
      if (savedPath === null) return { downloadId: -1, status: 'canceled' }
      return { downloadId: -1, status: 'success', localUri: savedPath }
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      console.error(error, '[file-download] desktop download failed')
      toast.error('下载失败', { description: filename })
      return { downloadId: -1, status: 'failed' }
    }
  }
  // Web：用隐藏 <a download> 触发下载。确认按钮点击后隔着一次异步签名请求，
  // window.open 会被部分浏览器弹窗拦截；同源 <a download> 不受影响。
  const anchor = document.createElement('a')
  anchor.href = opts.url
  if (opts.filename) anchor.download = opts.filename
  // 跨域地址返回网页（例如过期的下载链接）时 download 属性会被忽略；新标签兜住，
  // 不让浏览器把应用页面顶掉。命中下载的响应仍直接落盘，不新开标签。
  anchor.target = '_blank'
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  return { downloadId: -1, status: 'enqueued' }
}

/** Web：Blob + 隐藏 <a download> 导出文本。 */
function saveWebText(text: string, filename: string): void {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  // 延迟释放，避免部分浏览器还没开始下载就失效
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/**
 * Save in-memory text (e.g. diagnostics export) to a user-reachable file.
 *
 * - Android: native saveLocalFile via MediaStore Downloads (public「下载」目录)。
 * - iOS: Capacitor Filesystem writeFile 到 App Documents（Files 可见）。
 * - Web: Blob + 隐藏 <a download>。
 *
 * 与 enqueueDownload 不同：这里不经过 URL，内容由调用方直接提供。
 */
export async function saveLocalText(text: string, filename: string): Promise<string | null> {
  const safeName = sanitizeFilename(filename)
  if (isTauri()) {
    const savedPath = await tauriInvoke<string | null>('save_file', { filename: safeName, text })
    if (savedPath === null) return null
    const basename = savedPath.split(/[/\\]/).pop()
    return basename && basename.length > 0 ? basename : safeName
  }
  if (!isCapacitor()) {
    saveWebText(text, safeName)
    return safeName
  }
  if (Capacitor.getPlatform() === 'ios') {
    const { Directory, Encoding, Filesystem } = await import('@capacitor/filesystem')
    await Filesystem.writeFile({
      directory: Directory.Documents,
      path: safeName,
      data: text,
      encoding: Encoding.UTF8,
      recursive: true,
    })
    return safeName
  }
  const result = await getFileDownloadPlugin().saveLocalFile({ text, filename: safeName })
  return result.filename || safeName
}

/** Web：base64 → Blob → 隐藏 <a download>。 */
function saveWebBinary(base64: string, filename: string, mimeType: string): void {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  const blob = new Blob([bytes], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/**
 * Save in-memory binary (base64) to a user-reachable file.
 *
 * - Android: native saveLocalFile 的 base64 分支，经 MediaStore 写公共「下载」目录。
 * - iOS: Capacitor Filesystem writeFile（base64）到 App Documents（Files 可见）。
 * - Web: Blob + 隐藏 <a download>。
 */
/** 保存位置的人话说明（供调用方统一 toast，各平台文案不同）。 */
export function localBinaryLocationLabel(): string {
  if (isTauri()) return '你选择的位置'
  if (!isCapacitor()) return '浏览器下载'
  // 位置是用户找到文件的唯一线索，保留完整路径；去掉与后文重复的「文件 App →」前缀。
  if (Capacitor.getPlatform() === 'ios') return IOS_DOWNLOAD_LOCATION
  return '「下载」'
}

export interface SavedLocalBinary {
  filename: string
  uri?: string
  bytes: number
}

export async function saveLocalBinary(
  base64: string,
  filename: string,
  mimeType: string,
): Promise<SavedLocalBinary> {
  const safeName = sanitizeFilename(filename)
  // base64 → 字节数（精确），同时供导出对话框展示文件大小。
  const bytes = Math.floor((base64.length * 3) / 4)
  if (!isCapacitor()) {
    saveWebBinary(base64, safeName, mimeType)
    return { filename: safeName, bytes }
  }
  if (Capacitor.getPlatform() === 'ios') {
    const { Directory, Filesystem } = await import('@capacitor/filesystem')
    const written = await Filesystem.writeFile({
      directory: Directory.Documents,
      path: safeName,
      data: base64,
      recursive: true,
    })
    return { filename: safeName, uri: written.uri, bytes }
  }
  const result = await getFileDownloadPlugin().saveLocalFile({
    base64,
    filename: safeName,
    mimeType,
  })
  return { filename: result.filename || safeName, uri: result.uri, bytes }
}

/** 用系统应用打开已保存的文件（仅原生端；Web 无文件句柄）。 */
export async function openLocalBinary(uri: string, mimeType?: string): Promise<void> {
  await getFileDownloadPlugin().openSavedFile({ uri, mimeType })
}

/** 把已保存的文件分享到其他应用（仅原生端）。 */
export async function shareLocalBinary(uri: string, mimeType?: string): Promise<void> {
  await getFileDownloadPlugin().shareSavedFile({ uri, mimeType })
}

/**
 * Extract the display filename from a Server download URL.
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
