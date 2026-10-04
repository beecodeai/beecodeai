import { extname } from 'node:path'
import { attachmentPath } from './attachment-path.js'
import { RpcError } from './rpc.js'

export const ATTACHMENT_REF_PATTERN = /^(\d+)\.([A-Za-z0-9]{1,10})$/

const REF = ATTACHMENT_REF_PATTERN

/** 附件身份（对外引用携带的部分）：整数 id + 扩展名。 */
export interface AttachmentLocation {
  id: number
  extension: string
}

/** 行上的存储位置：身份 + 创建时间（磁盘按日期分目录，日期属内部布局，不进 ref）。 */
export interface AttachmentFileRow extends AttachmentLocation {
  createdAt: number
}

export function attachmentDate(createdAt: number): string {
  return new Date(createdAt).toISOString().slice(0, 10).replaceAll('-', '')
}

export function attachmentExtension(filename: string): string {
  const extension = extname(filename).slice(1)
  return /^[A-Za-z0-9]{1,10}$/.test(extension) ? extension.toLowerCase() : 'bin'
}

export function attachmentLocationMatches(
  row: { id: number; extension: string },
  location: AttachmentLocation,
): boolean {
  return row.id === location.id && row.extension === location.extension
}

/** ref 里 `mention://attachment/` 之后的相对路径（无日期）。 */
export function attachmentWirePath(location: AttachmentLocation): string {
  return `${location.id}.${location.extension}`
}

/** 磁盘上的相对路径（日期分目录，`<yyyymmdd>/<id>.<ext>`）。 */
export function attachmentRelativePath(row: AttachmentFileRow): string {
  return `${attachmentDate(row.createdAt)}/${attachmentWirePath(row)}`
}

export function attachmentRef(location: AttachmentLocation): string {
  return `mention://attachment/${attachmentWirePath(location)}`
}

export function parseAttachmentRef(value: string): AttachmentLocation {
  const match = REF.exec(
    value.startsWith('mention://attachment/') ? value.slice('mention://attachment/'.length) : value,
  )
  if (!match) throw new RpcError('InvalidParams', '附件引用无效')
  const rawId = match[1]
  const extension = match[2]
  if (rawId === undefined || extension === undefined)
    throw new RpcError('InvalidParams', '附件引用无效')
  const id = Number(rawId)
  if (!Number.isSafeInteger(id) || id <= 0) throw new RpcError('InvalidParams', '附件引用无效')
  return { id, extension: extension.toLowerCase() }
}

export function attachmentFilePath(root: string, row: AttachmentFileRow): string {
  return attachmentPath(root, attachmentRelativePath(row))
}
