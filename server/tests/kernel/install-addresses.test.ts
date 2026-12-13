import { describe, expect, it } from 'vitest'
import { parsePublicUrls, resolveInstallAddresses } from '../../src/install-addresses.js'

const INTERNAL_URL = 'http://server.tailnet.test:9630'
const PUBLIC_URL = 'https://center.example.test'

describe('parsePublicUrls', () => {
  it('逗号与空白分隔都认，归一为 origin 并按出现顺序去重', () => {
    expect(
      parsePublicUrls(
        'http://192.168.1.20:9630, http://100.64.0.10:9630/\nhttp://192.168.1.20:9630/install.sh',
      ),
    ).toEqual(['http://192.168.1.20:9630', 'http://100.64.0.10:9630'])
  })

  it('只留 http(s)：ftp、非 URL 与空值都跳过', () => {
    expect(parsePublicUrls('ftp://192.0.2.10:21 not-a-url http://ok.test:9630')).toEqual([
      'http://ok.test:9630',
    ])
  })

  it('排除只对本机有效的地址', () => {
    expect(
      parsePublicUrls(
        'http://localhost:9630 http://127.0.0.1:9630 http://0.0.0.0:9630 http://[::1]:9630 http://192.168.1.20:9630',
      ),
    ).toEqual(['http://192.168.1.20:9630'])
  })

  it('不设数量上限', () => {
    const raw = Array.from({ length: 12 }, (_, i) => `http://192.0.2.${i + 1}:9630`).join(',')
    expect(parsePublicUrls(raw)).toHaveLength(12)
  })

  it('缺省为空', () => {
    expect(parsePublicUrls(undefined)).toEqual([])
    expect(parsePublicUrls('')).toEqual([])
  })
})

describe('resolveInstallAddresses', () => {
  it('默认项来自 resolveInstallOrigin，配置地址依次跟在后面', () => {
    expect(
      resolveInstallAddresses({
        requestOrigin: 'http://192.0.2.15:9630',
        internalUrl: INTERNAL_URL,
        publicUrl: PUBLIC_URL,
        configuredUrls: ['http://192.168.1.20:9630', 'http://100.64.0.10:9630'],
      }),
    ).toEqual(['http://192.0.2.15:9630', 'http://192.168.1.20:9630', 'http://100.64.0.10:9630'])
  })

  it('默认项优先非回环：回环访问时用 INTERNAL_URL', () => {
    expect(
      resolveInstallAddresses({
        requestOrigin: 'http://127.0.0.1:9630',
        internalUrl: INTERNAL_URL,
        publicUrl: PUBLIC_URL,
        configuredUrls: [],
      }),
    ).toEqual([INTERNAL_URL])
  })

  it('部署本身只有回环地址时默认项就是回环（清单不为空）', () => {
    expect(
      resolveInstallAddresses({
        requestOrigin: 'http://127.0.0.1:9630',
        internalUrl: 'http://localhost:9630',
        publicUrl: 'http://localhost:9630',
        configuredUrls: [],
      }),
    ).toEqual(['http://localhost:9630'])
  })

  it('配置地址与默认项重复时只留一项', () => {
    expect(
      resolveInstallAddresses({
        requestOrigin: 'http://192.0.2.15:9630',
        internalUrl: INTERNAL_URL,
        publicUrl: PUBLIC_URL,
        configuredUrls: ['http://192.0.2.15:9630', 'http://192.168.1.20:9630'],
      }),
    ).toEqual(['http://192.0.2.15:9630', 'http://192.168.1.20:9630'])
  })
})
