import { parseAttachmentRef } from '@/lib/sdk/modules/attachment'
import { parseWorkfileRef } from '@/lib/sdk/modules/workfile'
import { getClient } from '@/services/agent-client'
import { getServerUrl } from '@/services/server-url'
import { isTauri } from '@/utils/platform'

export type FileResourceKind = 'attachment' | 'workfile'

export function fileResourceKind(raw: string | undefined): FileResourceKind | null {
  if (!raw) return null
  try {
    parseAttachmentRef(raw)
    return 'attachment'
  } catch {
    try {
      parseWorkfileRef(raw)
      return 'workfile'
    } catch {
      return null
    }
  }
}

export function isFileResourceUrl(raw: string | undefined): raw is string {
  return fileResourceKind(raw) !== null
}

export function extractStoredFilename(src: string): string {
  const kind = fileResourceKind(src)
  if (kind === 'attachment') return parseAttachmentRef(src)
  if (kind === 'workfile') return parseWorkfileRef(src)
  return src
}

export interface BuildFileResourceUrlOptions {
  filename?: string
  download?: boolean
}

export function buildFileResourceUrl(
  src: string,
  options: BuildFileResourceUrlOptions = {},
  fileAccessPaths?: Record<string, string>,
): string {
  const kind = fileResourceKind(src)
  const base = kind ? fileAccessPaths?.[src] : src
  if (!base) return src
  if (kind && isFileResourceUrl(base)) return src
  // Tauri 的 window.location.origin 是 WebView 资源协议地址，不是 Server；
  // 桌面用已保存的 Server URL 作为相对 base 的解析锚点。
  const origin = isTauri() ? getServerUrl() : window.location.origin
  if (!origin) return src
  const url = new URL(base, origin)
  const filename = options.filename?.trim()
  if (filename) url.searchParams.set('name', filename)
  if (options.download) url.searchParams.set('download', '1')
  return url.toString()
}

export function resolveFileResourceSrc(
  raw: string | undefined,
  filename?: string,
  fileAccessPaths?: Record<string, string>,
): string | undefined {
  return raw && isFileResourceUrl(raw)
    ? buildFileResourceUrl(raw, { filename }, fileAccessPaths)
    : raw
}

export async function getFileResourceUrl(
  ref: string,
  options: BuildFileResourceUrlOptions = {},
  fileAccessPaths?: Record<string, string>,
): Promise<string> {
  const mapped = buildFileResourceUrl(ref, options, fileAccessPaths)
  if (!isFileResourceUrl(mapped)) return mapped
  const client = getClient()
  if (!client) throw new Error('无法连接服务器，请稍后重试')
  const { accessPath } = await client.file.createAccessUrl(ref)
  return buildFileResourceUrl(accessPath, options)
}

export function withExtensionFallback(linkText: string, src: string): string {
  const filename = linkText.trim()
  if (!filename) return ''

  const stored = extractStoredFilename(src)
  const extensionMatch = /\.([A-Za-z0-9]{1,10})$/.exec(stored)
  if (!extensionMatch) return filename
  const suffix = `.${extensionMatch[1]}`
  if (filename.toLowerCase().endsWith(suffix.toLowerCase())) return filename
  // bin 是“没有可用扩展名”的存储占位（Dockerfile/.env 都会存成 .bin），不是真实后缀。
  // 大小写不敏感：ref 理论上已小写，这里仍防御大写 .BIN。
  if (suffix.toLowerCase() === '.bin') return filename

  const displayedExtension = /\.[A-Za-z0-9]{1,10}$/.exec(filename)
  return displayedExtension
    ? `${filename.slice(0, -displayedExtension[0].length)}${suffix}`
    : `${filename}${suffix}`
}
