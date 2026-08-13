import { isAbsolute, relative, resolve } from 'node:path'
import { RpcError } from './rpc.js'

export function attachmentPath(root: string, ref: string): string {
  if (isAbsolute(ref) || ref.includes('\0'))
    throw new RpcError('InvalidParams', 'Invalid attachment reference')
  const path = resolve(root, ref)
  const prefix = relative(resolve(root), path)
  if (prefix.startsWith('..') || isAbsolute(prefix))
    throw new RpcError('InvalidParams', 'Invalid attachment reference')
  return path
}
