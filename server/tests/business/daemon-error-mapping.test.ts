import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DaemonClientError } from '../../src/daemon-client.js'
import { DAEMON_PUBLIC_ERROR_CODES } from '../../src/daemon-error-contract.js'
import { daemonPublicRpcError } from '../../src/daemon-error-mapping.js'

describe('Daemon public error contract', () => {
  it('mechanically matches the canonical Daemon ErrorCode object', () => {
    const source = readFileSync(new URL('../../../daemon/src/errors.ts', import.meta.url), 'utf8')
    const objectSource = source.match(/export const ErrorCode = \{([\s\S]*?)\n\} as const/)?.[1]
    expect(objectSource).toBeDefined()
    const canonicalCodes = [...objectSource!.matchAll(/^\s{2}([A-Za-z][A-Za-z0-9]*):/gm)].map(
      (match) => match[1],
    )
    expect(DAEMON_PUBLIC_ERROR_CODES).toEqual(canonicalCodes)
    expect(new Set(DAEMON_PUBLIC_ERROR_CODES).size).toBe(DAEMON_PUBLIC_ERROR_CODES.length)
  })

  it('preserves a known public error message, data, and HTTP status', () => {
    const mapped = daemonPublicRpcError(
      new DaemonClientError('DaemonRpcError', 'runtime still active', {
        status: 409,
        code: 'SessionUnavailable',
        data: { taskId: 7 },
      }),
    )
    expect(mapped).toMatchObject({
      code: 'SessionUnavailable',
      message: 'runtime still active',
      data: { taskId: 7 },
      httpStatus: 409,
    })
  })

  it.each([
    [{ status: 500, code: 'PrivateDaemonCanary' }, 'unknown code'],
    [{ code: 'SessionUnavailable' }, 'missing response status'],
    [{ status: 409 }, 'missing error code'],
    [{ status: 200, code: 'SessionUnavailable' }, 'invalid success status'],
    [{ status: 700, code: 'SessionUnavailable' }, 'invalid response status'],
  ])('fails closed for %s (%s)', (data) => {
    expect(
      daemonPublicRpcError(new DaemonClientError('DaemonRpcError', 'private detail', data)),
    ).toMatchObject({
      code: 'InvalidDaemonResponse',
      message: 'Daemon returned an unknown error code',
    })
  })

  it('leaves transport errors to their caller-specific mapping', () => {
    expect(
      daemonPublicRpcError(new DaemonClientError('DaemonTimeout', 'timed out')),
    ).toBeUndefined()
  })
})
