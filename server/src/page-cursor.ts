import { RpcError } from './rpc.js'

export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 100

interface PageCursor {
  kind: string
  filter: string
  value: number
  id: number
}

export function encodePageCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

export function decodePageCursor(
  raw: string | undefined,
  expected: Pick<PageCursor, 'kind' | 'filter'>,
): Pick<PageCursor, 'value' | 'id'> | null {
  if (raw === undefined) return null
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<PageCursor>
    if (
      parsed.kind !== expected.kind ||
      parsed.filter !== expected.filter ||
      !Number.isSafeInteger(parsed.value) ||
      !Number.isSafeInteger(parsed.id) ||
      (parsed.value ?? -1) < 0 ||
      (parsed.id ?? 0) <= 0
    )
      throw new Error('cursor does not match query')
    return { value: parsed.value as number, id: parsed.id as number }
  } catch {
    throw new RpcError('InvalidParams', 'Invalid or mismatched page cursor')
  }
}
