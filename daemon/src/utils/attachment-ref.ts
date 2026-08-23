import { posix } from 'node:path'

const PREFIX = 'mention://attachment/'

export function attachmentRelativePath(ref: string): string {
  if (!ref.startsWith(PREFIX)) throw new Error('Invalid attachment ref')
  const relative = ref.slice(PREFIX.length)
  let decoded: string
  try {
    decoded = decodeURIComponent(relative)
  } catch {
    throw new Error('Invalid attachment ref')
  }
  if (
    !relative ||
    relative.startsWith('/') ||
    relative.includes('\\') ||
    relative.includes('//') ||
    decoded !== relative ||
    posix.normalize(relative) !== relative ||
    relative.split('/').some((segment) => !segment || segment === '.' || segment === '..')
  )
    throw new Error('Invalid attachment ref')
  return relative
}

export function attachmentDownloadPath(ref: string): string {
  return `/api/attachment/${attachmentRelativePath(ref)}`
}
