import { describe, expect, it } from 'vitest'
import {
  decodeDaemonInstallConfig,
  encodeDaemonInstallConfig,
} from '../../src/daemon-install-config.js'

describe('daemon install config', () => {
  it('round-trips serverUrl, computerId and enrollmentCode', () => {
    const encoded = encodeDaemonInstallConfig({
      serverUrl: 'http://127.0.0.1:9630',
      computerId: 12,
      enrollmentCode: 'secret-code',
    })
    expect(decodeDaemonInstallConfig(encoded.daemonInstallConfig)).toEqual({
      serverUrl: 'http://127.0.0.1:9630',
      computerId: 12,
      enrollmentCode: 'secret-code',
    })
  })

  it('rejects malformed or non-http payloads', () => {
    expect(decodeDaemonInstallConfig('not-a-code')).toBeNull()
    expect(decodeDaemonInstallConfig('beecodeai_%%%')).toBeNull()
    const bad =
      'beecodeai_' +
      Buffer.from(
        JSON.stringify({
          serverUrl: 'file:///etc/passwd',
          computerId: 1,
          enrollmentCode: 'x',
        }),
      ).toString('base64url')
    expect(decodeDaemonInstallConfig(bad)).toBeNull()
  })
})
