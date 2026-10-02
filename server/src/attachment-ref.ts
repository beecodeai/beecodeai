import { extname } from 'node:path'
import { attachmentPath } from './attachment-path.js'
import { RpcError } from './rpc.js'

export const ATTACHMENT_REF_PATTERN =
  /^(\d{8})\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([A-Za-z0-9]{1,10})$/i

const REF = ATTACHMENT_REF_PATTERN

export interface AttachmentLocation {
  date: string
  id: string
  extension: string
}

export function attachmentDate(createdAt: number): string {
  return new Date(createdAt).toISOString().slice(0, 10).replaceAll('-', '')
}

export function attachmentExtension(filename: string): string {
  const extension = extname(filename).slice(1)
  return /^[A-Za-z0-9]{1,10}$/.test(extension) ? extension.toLowerCase() : 'bin'
}

export function attachmentLocationMatches(
  row: { createdAt: number; id: string; extension: string },
  location: AttachmentLocation,
): boolean {
  return (
    attachmentDate(row.createdAt) === location.date &&
    row.id === location.id &&
    row.extension === location.extension
  )
}

export function attachmentRelativePath(location: AttachmentLocation): string {
  return `${location.date}/${location.id}.${location.extension}`
}

export function attachmentRef(location: AttachmentLocation): string {
  return `mention://attachment/${attachmentRelativePath(location)}`
}

export function parseAttachmentRef(value: string): AttachmentLocation {
  const match = REF.exec(
    value.startsWith('mention://attachment/') ? value.slice('mention://attachment/'.length) : value,
  )
  if (!match) throw new RpcError('InvalidParams', 'Invalid attachment reference')
  const [, date, id, extension] = match
  if (!date || !id || !extension)
    throw new RpcError('InvalidParams', 'Invalid attachment reference')
  return { date, id, extension: extension.toLowerCase() }
}

export function attachmentFilePath(root: string, location: AttachmentLocation): string {
  return attachmentPath(root, attachmentRelativePath(location))
}
