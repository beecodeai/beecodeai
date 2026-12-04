import { describe, expect, it } from 'vitest'
import { hasLocalRuntime, isLocalServerUrl } from '@/services/local-runtime'

describe('本机服务地址判断', () => {
  it('matches the local server by port and host', () => {
    expect(isLocalServerUrl('http://127.0.0.1:9630')).toBe(true)
    expect(isLocalServerUrl('http://localhost:9630')).toBe(true)
    // 端口不同就不是同一个服务端；这也避免把 127.0.0.1:8080 当成自己的。
    expect(isLocalServerUrl('http://127.0.0.1:9631')).toBe(false)
    expect(isLocalServerUrl('http://127.0.0.1:8080')).toBe(false)
    expect(isLocalServerUrl('http://192.0.2.5:9630')).toBe(false)
    expect(isLocalServerUrl(null)).toBe(false)
    expect(isLocalServerUrl('not a url')).toBe(false)
  })

  it('uses the native loopback port when the plugin reports one', () => {
    expect(isLocalServerUrl('http://127.0.0.1:23104', undefined, 'http://127.0.0.1:23104')).toBe(
      true,
    )
    expect(isLocalServerUrl('http://127.0.0.1:9630', undefined, 'http://127.0.0.1:23104')).toBe(
      false,
    )
  })

  it('accepts any address the plugin reports for this phone', () => {
    // 用户手填手机上显示的局域网 / 私有网络地址时，也要认成本机（否则不可达时不落本机页）。
    const addresses = [
      { url: 'http://192.0.2.5:9630', type: 'wifi' as const },
      { url: 'http://100.64.1.5:9630', type: 'vpn' as const },
    ]
    expect(isLocalServerUrl('http://192.0.2.5:9630', addresses)).toBe(true)
    expect(isLocalServerUrl('http://100.64.1.5:9630', addresses)).toBe(true)
    expect(isLocalServerUrl('http://192.0.2.6:9630', addresses)).toBe(false)
    expect(isLocalServerUrl('http://192.0.2.5:9630', [])).toBe(false)
  })

  it('has no local runtime in a plain browser', () => {
    expect(hasLocalRuntime()).toBe(false)
  })
})
