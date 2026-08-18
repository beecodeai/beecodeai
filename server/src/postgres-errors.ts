import { RpcError } from './errors.js'

function sqlState(error: unknown): string {
  let current = error
  const seen = new Set<unknown>()
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current)
    if ('code' in current && typeof current.code === 'string') return current.code
    current = 'cause' in current ? current.cause : undefined
  }
  return ''
}

export function mapPostgresError(error: unknown): Error {
  if (error instanceof RpcError) return error
  switch (sqlState(error)) {
    case '23505':
      return new RpcError('ObjectAlreadyExists', 'Object already exists')
    case '23503':
      return new RpcError('ObjectNotFound', 'Referenced object not found')
    case '23502':
    case '23514':
      return new RpcError('InvalidParams', 'Canonical constraint failed')
    case '55P03':
      return new RpcError('ObjectInUse', 'Database object is in use')
    default:
      return error instanceof Error ? error : new Error(String(error))
  }
}
