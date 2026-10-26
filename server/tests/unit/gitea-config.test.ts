import { describe, expect, it } from 'vitest'
import {
  normalizeGiteaBaseUrl,
  readGiteaConfigFromRows,
  readGiteaOrgConfigFromRows,
  validateGiteaBaseUrl,
} from '../../src/gitea-config.js'
import type { ServerConfigRows } from '../../src/server-config.js'

function rowsOf(entries: Record<string, string>): ServerConfigRows {
  return new Map(Object.entries(entries).map(([key, value]) => [key, { value, updatedAt: 1 }]))
}

describe('normalizeGiteaBaseUrl', () => {
  it('trims whitespace and trailing slashes only', () => {
    expect(normalizeGiteaBaseUrl('  http://gitea.test:13300/  ')).toBe('http://gitea.test:13300')
    expect(normalizeGiteaBaseUrl('http://gitea.test:13300///')).toBe('http://gitea.test:13300')
    expect(normalizeGiteaBaseUrl('HTTP://Gitea.Test:13300')).toBe('HTTP://Gitea.Test:13300')
  })
})

describe('validateGiteaBaseUrl', () => {
  it('accepts http(s) roots with optional trailing slash', () => {
    expect(validateGiteaBaseUrl('http://gitea.test:13300')).toBeNull()
    expect(validateGiteaBaseUrl('https://gitea.test')).toBeNull()
    expect(validateGiteaBaseUrl('http://gitea.test:13300/')).toBeNull()
  })

  it('rejects subpath, query, hash, userinfo, non-http and malformed values', () => {
    expect(validateGiteaBaseUrl('http://gitea.test/gitea')).toContain('子路径')
    expect(validateGiteaBaseUrl('http://gitea.test/?x=1')).toContain('查询参数')
    expect(validateGiteaBaseUrl('http://gitea.test/#frag')).toContain('查询参数')
    expect(validateGiteaBaseUrl('http://user:pass@gitea.test')).toContain('用户名或密码')
    expect(validateGiteaBaseUrl('ftp://gitea.test')).toContain('http')
    expect(validateGiteaBaseUrl('gitea.test:13300')).toContain('http')
    expect(validateGiteaBaseUrl('')).toContain('不能为空')
  })
})

describe('readGiteaConfigFromRows', () => {
  it('treats the default source name and client id as configured and reports missing labels in page order', () => {
    const { values, missing } = readGiteaConfigFromRows(
      rowsOf({ BEECODEAI_SERVER_GITEA_URL: 'http://gitea.test' }),
    )
    expect(values.sourceName).toBe('beecodeai')
    expect(values.clientId).toBe('beecodeai')
    expect(missing).toEqual(['服务令牌', 'OIDC 客户端密钥'])
  })

  it('reports no missing keys when all five are present', () => {
    const { missing } = readGiteaConfigFromRows(
      rowsOf({
        BEECODEAI_SERVER_GITEA_URL: 'http://gitea.test',
        BEECODEAI_SERVER_GITEA_SERVICE_TOKEN: 'token',
        BEECODEAI_SERVER_GITEA_SSO_SOURCE_NAME: 'beecodeai',
        BEECODEAI_SERVER_OIDC_CLIENT_ID: 'client',
        BEECODEAI_SERVER_OIDC_CLIENT_SECRET: 'secret',
      }),
    )
    expect(missing).toEqual([])
  })
})
describe('readGiteaOrgConfigFromRows', () => {
  const baseRows = rowsOf({
    BEECODEAI_SERVER_GITEA_URL: 'http://gitea.test:13300',
    BEECODEAI_SERVER_GITEA_SERVICE_TOKEN: 'token',
  })

  it('falls back to the default org when the env is missing or blank, and never reads server_configs', () => {
    const withDbRow = rowsOf({
      BEECODEAI_SERVER_GITEA_URL: 'http://gitea.test:13300',
      BEECODEAI_SERVER_GITEA_SERVICE_TOKEN: 'token',
      BEECODEAI_SERVER_GITEA_ORG: 'from-db',
    })
    expect(readGiteaOrgConfigFromRows(withDbRow, {}).orgName).toBe('beecodeai')
    expect(
      readGiteaOrgConfigFromRows(withDbRow, { BEECODEAI_SERVER_GITEA_ORG: '   ' }).orgName,
    ).toBe('beecodeai')
    expect(readGiteaOrgConfigFromRows(withDbRow, {}).missing).toEqual([])
  })

  it('trims the env value, uses it over the default, and reports no missing items', () => {
    const read = readGiteaOrgConfigFromRows(baseRows, {
      BEECODEAI_SERVER_GITEA_ORG: '  acceptance-org ',
    })
    expect(read.orgName).toBe('acceptance-org')
    expect(read.giteaUrl).toBe('http://gitea.test:13300')
    expect(read.serviceToken).toBe('token')
    expect(read.missing).toEqual([])
  })

  it('lists missing labels in page order', () => {
    const read = readGiteaOrgConfigFromRows(new Map(), {})
    expect(read.missing).toEqual(['Gitea 地址', '服务令牌'])
  })
})
