import { parseAttachmentRef } from '@/lib/sdk/modules/attachment'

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

export function withExtensionFallback(linkText: string, _src?: string): string {
  return linkText || '附件'
}
