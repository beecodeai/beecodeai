import { RpcError } from './errors.js'

export function mapSqliteError(error: unknown): Error {
  if (error instanceof RpcError) return error
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : ''
  const message = error instanceof Error ? error.message : String(error)
  if (
    code === 'SQLITE_BUSY' ||
    code === 'SQLITE_LOCKED' ||
    /database (?:is )?locked/i.test(message)
  )
    return new RpcError('ObjectInUse', 'Database is busy')
  if (/UNIQUE constraint failed|PRIMARY KEY/i.test(message))
    return new RpcError('ObjectAlreadyExists', 'Object already exists')
  if (/FOREIGN KEY constraint failed/i.test(message))
    return new RpcError('ObjectNotFound', 'Referenced object not found', {
      object_type: 'referenced_object',
      object_id: null,
    })
  if (/CHECK constraint failed|NOT NULL constraint failed/i.test(message))
    return new RpcError('InvalidParams', 'Canonical constraint failed')
  return error instanceof Error ? error : new Error(message)
}
