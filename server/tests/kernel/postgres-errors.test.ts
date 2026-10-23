import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { describe, expect, it } from 'vitest'
import { mapPostgresError } from '../../src/postgres-errors.js'
import { RpcError } from '../../src/rpc.js'

function postgresError(code: string): Error & { code: string } {
  return Object.assign(new Error('provider detail must not escape'), { code })
}

describe('PostgreSQL error mapping', () => {
  it('does not retain a Server SQLite error adapter after the PostgreSQL migration', () => {
    expect(existsSync(join(process.cwd(), 'src/sqlite-errors.ts'))).toBe(false)
  })

  it.each([
    ['23505', 'ObjectAlreadyExists'],
    ['23502', 'InvalidParams'],
    ['23514', 'InvalidParams'],
    ['55P03', 'ObjectInUse'],
    ['40P01', 'ObjectInUse'],
  ])('maps SQLSTATE %s to stable RPC code %s', (sqlstate, rpcCode) => {
    const mapped = mapPostgresError(postgresError(sqlstate))
    expect(mapped).toBeInstanceOf(RpcError)
    expect((mapped as RpcError).code).toBe(rpcCode)
    expect(mapped.message).not.toContain('provider detail')
  })

  it('maps the PostgreSQL cause wrapped by Drizzle without exposing query details', () => {
    const wrapped = new DrizzleQueryError(
      'insert into credentials values ($1)',
      ['secret'],
      postgresError('23505'),
    )
    const mapped = mapPostgresError(wrapped)
    expect(mapped).toBeInstanceOf(RpcError)
    expect((mapped as RpcError).code).toBe('ObjectAlreadyExists')
    expect(mapped.message).not.toContain('secret')
  })

  it('preserves existing RPC errors and exposes unknown failures', () => {
    const rpc = new RpcError('ObjectNotFound', 'missing')
    expect(mapPostgresError(rpc)).toBe(rpc)
    const unknown = postgresError('99999')
    expect(mapPostgresError(unknown)).toBe(unknown)
  })
})
