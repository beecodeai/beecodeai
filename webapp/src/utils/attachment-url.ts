import { parseAttachmentRef } from '@/lib/sdk/modules/attachment'
import { getClient } from '@/services/agent-client'

export function isAttachmentUrl(raw: string | undefined): raw is string {
  if (!raw) return false
  try {
    parseAttachmentRef(raw)
    return true
  } catch {
    return false
  }
}
export function getAttachmentId(src: string): string {
  return parseAttachmentRef(src)
}
export function extractStoredFilename(src: string): string {
  return getAttachmentId(src)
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
  return getClient()?.attachment.downloadUrl(src, displayName || undefined, opts?.download) ?? src
}
export function resolveAttachmentSrc(raw: string | undefined): string | undefined {
  return raw && isAttachmentUrl(raw) ? buildAttachmentUrl(raw, '') : raw
}
export function withExtensionFallback(linkText: string, _src?: string): string {
  return linkText || '附件'
}
