import { readFileSync } from 'node:fs'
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

  // 跨模块契约：fixture 归 Server（生产者），deploy 验收测试按路径读取，不 import Server 源码。
  // 编码器一改这里就红，逼着同步 fixture，deploy 侧不需要各自手搓格式。
  it('matches the shared contract fixture consumed by deploy acceptance', () => {
    const fixture = JSON.parse(
      readFileSync(
        new URL('../fixtures/daemon-install-config.contract.json', import.meta.url),
        'utf8',
      ),
    ) as {
      input: Parameters<typeof encodeDaemonInstallConfig>[0]
      encoded: ReturnType<typeof encodeDaemonInstallConfig>
    }
    expect(encodeDaemonInstallConfig(fixture.input)).toEqual(fixture.encoded)
    expect(decodeDaemonInstallConfig(fixture.encoded.daemonInstallConfig)).toEqual(fixture.input)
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
