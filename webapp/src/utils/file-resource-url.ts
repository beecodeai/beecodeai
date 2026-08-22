import { parseAttachmentRef } from '@/lib/sdk/modules/attachment'
import { parseWorkfileRef } from '@/lib/sdk/modules/workfile'
import { getClient } from '@/services/agent-client'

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

export function buildFileResourceUrl(src: string): string {
  const client = getClient()
  const kind = fileResourceKind(src)
  if (kind === 'attachment') return client?.attachment.downloadUrl(src) ?? src
  if (kind === 'workfile') return client?.workfile.downloadUrl(src) ?? src
  return src
}

export function resolveFileResourceSrc(raw: string | undefined): string | undefined {
  return raw && isFileResourceUrl(raw) ? buildFileResourceUrl(raw) : raw
}

export function withExtensionFallback(linkText: string, src: string): string {
  if (linkText) return linkText
  return fileResourceKind(src) === 'attachment' ? '附件' : '文件'
}
