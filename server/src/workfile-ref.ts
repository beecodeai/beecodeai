import { extname } from 'node:path'
import { RpcError } from './rpc.js'

const WORKFILE_REF = /^([1-9]\d*)\/([1-9]\d*)\.([a-z0-9]{1,10})$/

export interface WorkfileLocation {
  computerId: number
  id: number
  extension: string
}

export function workfileExtension(filename: string): string {
  const extension = extname(filename).slice(1)
  return /^[A-Za-z0-9]{1,10}$/.test(extension) ? extension.toLowerCase() : 'bin'
}

export function workfileLocationMatches(
  row: { computerId: number; extension: string },
  location: WorkfileLocation,
): boolean {
  return row.computerId === location.computerId && row.extension === location.extension
}

export function createWorkfileRef(location: WorkfileLocation): string {
  return `mention://workfile/${location.computerId}/${location.id}.${location.extension}`
}

export function parseWorkfileRef(value: string): WorkfileLocation {
  const relative = value.startsWith('mention://workfile/')
    ? value.slice('mention://workfile/'.length)
    : value
  const match = WORKFILE_REF.exec(relative)
  const computerId = Number(match?.[1])
  const id = Number(match?.[2])
  const extension = match?.[3]
  if (!match || !Number.isSafeInteger(computerId) || !Number.isSafeInteger(id) || !extension)
    throw new RpcError('InvalidParams', 'Invalid canonical Workfile reference')
  return { computerId, id, extension }
}
