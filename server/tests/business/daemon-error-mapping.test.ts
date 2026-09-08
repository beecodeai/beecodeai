import { describe, expect, it } from 'vitest'
import { DaemonClientError } from '../../src/daemon-client.js'
import { daemonRpcError } from '../../src/daemon-error-mapping.js'

describe('Daemon business error propagation', () => {
  it('preserves any structured business error without a mirrored code allowlist', () => {
    const mapped = daemonRpcError(
      new DaemonClientError('DaemonRpcError', 'future detail', {
        status: 200,
        code: 'FutureDaemonBusinessError',
        data: { taskId: 7 },
      }),
    )
    expect(mapped).toMatchObject({
      code: 'FutureDaemonBusinessError',
      message: 'future detail',
      data: { taskId: 7 },
      httpStatus: 200,
    })
  })

  it('rejects a malformed business error without a code', () => {
    expect(
      daemonRpcError(new DaemonClientError('DaemonRpcError', 'invalid detail', { status: 500 })),
    ).toMatchObject({
      code: 'InvalidDaemonResponse',
      message: 'Daemon returned an invalid error',
    })
  })

  it('leaves transport errors to their caller-specific mapping', () => {
    expect(daemonRpcError(new DaemonClientError('DaemonTimeout', 'timed out'))).toBeUndefined()
  })
})
