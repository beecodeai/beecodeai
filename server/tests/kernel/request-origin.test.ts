import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  isValidHost,
  resolveInstallOrigin,
  resolveReachableOrigin,
  resolveRequestOrigin,
} from '../../src/request-origin.js'

const INTERNAL_URL = 'http://server.tailnet.test:9630'
const PUBLIC_URL = 'https://center.example.test'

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

  it('拒绝非法 Host、userinfo、路径、越界端口与控制字符', () => {
    for (const host of ['evil.test/path', 'user@evil.test', 'a b', 'x\r\ny', '']) {
      expect(resolveRequestOrigin(request({ host }), 'direct')).toBeUndefined()
    }
  })

  it('接受显式默认端口与内网下划线机器名', () => {
    // URL 解析器会把与协议一致的默认端口归一化掉，不能因此判非法导致地址回落。
    expect(isValidHost('example.com:80')).toBe(true)
    expect(isValidHost('example.com:443')).toBe(true)
    expect(isValidHost('[::1]:80')).toBe(true)
    expect(isValidHost('my_host:9630')).toBe(true)
    expect(resolveRequestOrigin(request({ host: 'example.com:80' }), 'direct')).toBe(
      'http://example.com',
    )
    expect(resolveRequestOrigin(request({ host: '[::1]:80' }), 'direct')).toBe('http://[::1]')
    expect(
      resolveRequestOrigin(
        request({
          host: '127.0.0.1:9630',
          'x-forwarded-host': 'example.com:80',
          'x-forwarded-proto': 'https',
        }),
        'internal-proxy',
      ),
    ).toBe('https://example.com:80')
  })

  it('resolveReachableOrigin 用非本机访问地址作为分享链接基地址', () => {
    const publicUrl = 'http://localhost:9630'
    for (const origin of [
      'http://192.0.2.15:9630',
      'http://100.64.0.1:9630',
      'https://code.company.com',
    ]) {
      expect(resolveReachableOrigin(origin, publicUrl)).toBe(origin)
    }
  })

  it('resolveReachableOrigin 对本机地址回落到 PUBLIC_URL', () => {
    const publicUrl = 'http://192.0.2.15:9630'
    for (const origin of [
      'http://localhost:9630',
      'http://api.localhost:9630',
      'http://127.0.0.1:9630',
      'http://127.9.9.9:9630',
      'http://[::1]:9630',
      'http://0.0.0.0:9630',
      'http://[::]:9630',
      undefined,
    ]) {
      expect(resolveReachableOrigin(origin, publicUrl)).toBe(publicUrl)
    }
  })

  it('resolveInstallOrigin 用非本机访问地址，忽略两个配置地址', () => {
    expect(resolveInstallOrigin('http://192.0.2.15:9630', INTERNAL_URL, PUBLIC_URL)).toBe(
      'http://192.0.2.15:9630',
    )
  })

  it('resolveInstallOrigin 对回环访问地址回落到可用的 daemon 地址', () => {
    // INTERNAL_URL 是部署指定的 daemon 地址：优先保留它的用途。
    for (const origin of ['http://localhost:9630', 'http://127.0.0.1:9630', 'http://[::1]:9630']) {
      expect(resolveInstallOrigin(origin, INTERNAL_URL, PUBLIC_URL)).toBe(INTERNAL_URL)
    }
  })

  it('resolveInstallOrigin 对取不到的访问地址同样回到 daemon 地址', () => {
    expect(resolveInstallOrigin(undefined, INTERNAL_URL, PUBLIC_URL)).toBe(INTERNAL_URL)
  })

  it('resolveInstallOrigin 在 INTERNAL_URL 本身是本机地址时退到 PUBLIC_URL', () => {
    // 安卓内置 Server：监听 0.0.0.0、INTERNAL_URL 写死回环，PUBLIC_URL 是手机局域网地址。
    for (const internalUrl of [
      'http://127.0.0.1:9630',
      'http://localhost:9630',
      'http://[::]:9630',
    ]) {
      for (const origin of ['http://127.0.0.1:9630', undefined]) {
        expect(resolveInstallOrigin(origin, internalUrl, PUBLIC_URL)).toBe(PUBLIC_URL)
      }
    }
  })

  it('isValidHost 接受域名/IPv4/[IPv6]:端口', () => {
    expect(isValidHost('server.tailnet.test:9630')).toBe(true)
    expect(isValidHost('192.0.2.15:9630')).toBe(true)
    expect(isValidHost('[::1]:9630')).toBe(true)
    expect(isValidHost('a/b')).toBe(false)
    expect(isValidHost('a:99999')).toBe(false)
  })
})
