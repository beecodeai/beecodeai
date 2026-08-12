import { getServerUrl } from '@/services/server-url'

const ATTACHMENT_PREFIX = 'attachment://'
export function isAttachmentUrl(raw: string | undefined): raw is string {
  return !!raw?.startsWith(ATTACHMENT_PREFIX)
}
export function getAttachmentId(src: string): string {
  return src.slice(ATTACHMENT_PREFIX.length)
}
export function extractStoredFilename(src: string): string {
  return getAttachmentId(src).split('/').at(-1) || 'file'
}
export interface BuildAttachmentUrlOpts {
  download?: boolean
}
export function buildAttachmentUrl(
  src: string,
  displayName: string,
  opts?: BuildAttachmentUrlOpts,
): string {
  if (!isAttachmentUrl(src)) return src
  const serverUrl = getServerUrl()
  if (!serverUrl) return src
  const query = new URLSearchParams({ id: getAttachmentId(src) })
  if (displayName) query.set('name', displayName)
  if (opts?.download) query.set('download', '1')
  return `${serverUrl}/api/attachment/download?${query}`
}
export function resolveAttachmentSrc(raw: string | undefined): string | undefined {
  return raw && isAttachmentUrl(raw) ? buildAttachmentUrl(raw, '') : raw
}
export function withExtensionFallback(linkText: string, src: string): string {
  if (!linkText) return extractStoredFilename(src)
  if (/\.\w+$/.test(linkText)) return linkText
  const stored = extractStoredFilename(src)
  const ext = stored.split('.').pop()
  return !ext || ext === stored ? linkText : `${linkText}.${ext}`
}
