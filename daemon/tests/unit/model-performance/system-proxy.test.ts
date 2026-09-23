import { describe, expect, it } from 'vitest'
import { resolveProxy } from '../../../src/local-model-gateway/gateway'
import { captureProxySnapshot } from '../../../src/local-model-gateway/service'
import {
  parseScutilProxy,
  parseWinInetProxy,
  readSystemProxy,
} from '../../../src/local-model-gateway/system-proxy'

const SCUTIL = [
  '<dictionary> {',
  '  ExceptionsList : <array> {',
  '    0 : 127.0.0.1',
  '    1 : 10.0.0.0/8',
  '    2 : *.local',
  '  }',
  '  HTTPEnable : 1',
  '  HTTPPort : 7890',
  '  HTTPProxy : 127.0.0.1',
  '  HTTPSEnable : 1',
  '  HTTPSPort : 7890',
  '  HTTPSProxy : 127.0.0.1',
  '  ProxyAutoConfigEnable : 0',
  '  SOCKSEnable : 1',
  '  SOCKSPort : 1080',
  '  SOCKSProxy : 127.0.0.1',
  '}',
].join('\n')

describe('system proxy parsing', () => {
  it('parses macOS scutil static proxies and exceptions', () => {
    expect(parseScutilProxy(SCUTIL)).toEqual({
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      allProxy: 'socks5://127.0.0.1:1080',
      noProxy: '127.0.0.1,10.0.0.0/8,*.local',
    })
  })

  it('marks macOS PAC without a static proxy', () => {
    const pac = [
      '<dictionary> {',
      '  ProxyAutoConfigEnable : 1',
      '  ProxyAutoConfigURLString : http://pac.example/proxy.pac',
      '}',
    ].join('\n')
    expect(parseScutilProxy(pac)).toEqual({ autoConfig: true })
  })

  it('parses WinINET static proxies and filters <local>', () => {
    expect(
      parseWinInetProxy({
        proxyEnable: '0x1',
        proxyServer: 'http=1.2.3.4:8080;https=1.2.3.4:8443;socks=1.2.3.4:1080',
        proxyOverride: '<local>;*.corp.example',
      }),
    ).toEqual({
      httpProxy: 'http://1.2.3.4:8080',
      httpsProxy: 'http://1.2.3.4:8443',
      allProxy: 'socks5://1.2.3.4:1080',
      noProxy: '*.corp.example',
    })
    expect(parseWinInetProxy({ proxyEnable: '0x1', proxyServer: 'proxy.example:3128' })).toEqual({
      httpProxy: 'http://proxy.example:3128',
      httpsProxy: 'http://proxy.example:3128',
    })
  })

  it('fails open to null when the platform probe throws or is unsupported', () => {
    const throwing = () => {
      throw new Error('probe failed')
    }
    expect(readSystemProxy('darwin', throwing)).toBeNull()
    expect(readSystemProxy('win32', throwing)).toBeNull()
    expect(readSystemProxy('linux', throwing)).toBeNull()
    expect(readSystemProxy('darwin', () => SCUTIL)).toMatchObject({
      httpProxy: 'http://127.0.0.1:7890',
    })
  })

  it('marks WinINET PAC and ignores a disabled proxy', () => {
    expect(
      parseWinInetProxy({ proxyEnable: '0x0', proxyServer: 'x:1', autoConfigUrl: 'http://pac' }),
    ).toEqual({
      autoConfig: true,
    })
  })
})

describe('resolveProxy with system fallback', () => {
  const target = new URL('https://api.example.com/v1/messages')

  it('prefers env over system', () => {
    expect(
      resolveProxy(target, { httpsProxy: 'http://env:1', systemHttpsProxy: 'http://sys:2' }),
    ).toMatchObject({ mode: 'http', source: 'login_env', proxyUrl: 'http://env:1' })
  })

  it('falls back to a system static proxy', () => {
    expect(resolveProxy(target, { systemHttpsProxy: 'http://sys:2' })).toMatchObject({
      mode: 'http',
      source: 'system_proxy',
      proxyUrl: 'http://sys:2',
    })
    expect(resolveProxy(target, { systemAllProxy: 'socks5://sys:1080' })).toMatchObject({
      mode: 'socks',
      source: 'system_proxy',
    })
  })

  it('marks PAC as system_pac_unsupported instead of silently going direct', () => {
    expect(resolveProxy(target, { autoConfig: true })).toMatchObject({
      mode: 'unknown',
      source: 'system_pac_unsupported',
    })
  })

  it('marks an unparsable proxy as invalid_proxy', () => {
    expect(resolveProxy(target, { systemHttpsProxy: 'not a url' })).toMatchObject({
      mode: 'direct',
      source: 'invalid_proxy',
    })
  })

  it('keeps no_proxy priority over system proxy', () => {
    expect(
      resolveProxy(target, { systemHttpsProxy: 'http://sys:2', noProxy: 'api.example.com' }),
    ).toMatchObject({ mode: 'direct', source: 'no_proxy' })
  })
})

describe('captureProxySnapshot with system fallback', () => {
  it('merges env and system no_proxy and keeps system proxies separate', () => {
    const snapshot = captureProxySnapshot(
      { NO_PROXY: 'env.local' },
      { httpProxy: 'http://sys:1', noProxy: 'sys.local,sys2.local' },
    )
    expect(snapshot.httpProxy).toBeUndefined()
    expect(snapshot.systemHttpProxy).toBe('http://sys:1')
    expect(snapshot.noProxy).toBe('env.local,sys.local,sys2.local')
  })

  it('carries the PAC flag through', () => {
    expect(captureProxySnapshot({}, { autoConfig: true }).autoConfig).toBe(true)
  })
})
