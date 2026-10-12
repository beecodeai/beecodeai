import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { isValidHost, resolveRequestOrigin } from '../../src/request-origin.js'

function request(headers: Record<string, string>): IncomingMessage {
  return { headers } as unknown as IncomingMessage
}

describe('resolveRequestOrigin', () => {
  it('direct 模式只认 Host + http，忽略转发头', () => {
    expect(
      resolveRequestOrigin(
        request({ host: '192.0.2.15:9630', 'x-forwarded-host': 'evil.test' }),
        'direct',
      ),
    ).toBe('http://192.0.2.15:9630')
  })

  it('internal-proxy 模式信任转发头，且协议大小写不敏感', () => {
    expect(
      resolveRequestOrigin(
        request({
          host: '127.0.0.1:9630',
          'x-forwarded-host': 'ai.company.com',
          'x-forwarded-proto': 'HTTPS',
        }),
        'internal-proxy',
      ),
    ).toBe('https://ai.company.com')
  })

  it('拒绝非法 Host、userinfo、路径与控制字符', () => {
    for (const host of ['evil.test/path', 'user@evil.test', 'a b', 'x\r\ny', '']) {
      expect(resolveRequestOrigin(request({ host }), 'direct')).toBeUndefined()
    }
  })

  it('isValidHost 接受域名/IPv4/[IPv6]:端口', () => {
    expect(isValidHost('server.tailnet.test:9630')).toBe(true)
    expect(isValidHost('192.0.2.15:9630')).toBe(true)
    expect(isValidHost('[::1]:9630')).toBe(true)
    expect(isValidHost('a/b')).toBe(false)
  })
})
