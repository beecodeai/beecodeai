import { isAbsolute, relative, resolve } from 'node:path'
import { RpcError } from './rpc.js'

export function attachmentPath(root: string, ref: string): string {
  if (isAbsolute(ref) || ref.includes('\0'))
    throw new RpcError('InvalidParams', '附件引用无效')
  const path = resolve(root, ref)
  const prefix = relative(resolve(root), path)
  if (prefix.startsWith('..') || isAbsolute(prefix))
    throw new RpcError('InvalidParams', '附件引用无效')
  return path
}
