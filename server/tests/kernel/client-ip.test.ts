import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { normalizeIp, parseClientIpMode, resolveSourceIp } from '../../src/client-ip.js'

function makeRequest(
  headers: Record<string, string | string[]>,
  remoteAddress?: string,
): IncomingMessage {
  return { headers, socket: { remoteAddress } } as unknown as IncomingMessage
}

describe('normalizeIp', () => {
  it('去掉 IPv4-mapped IPv6 前缀（大小写不敏感）', () => {
    expect(normalizeIp('::ffff:1.2.3.4')).toBe('1.2.3.4')
    expect(normalizeIp('::FFFF:1.2.3.4')).toBe('1.2.3.4')
  })

  it('保留纯 IPv4/IPv6，去掉首尾空白', () => {
    expect(normalizeIp(' 1.2.3.4 ')).toBe('1.2.3.4')
    expect(normalizeIp('::1')).toBe('::1')
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8::1')
  })

  it('空值或去前缀后为空返回 undefined', () => {
    expect(normalizeIp(undefined)).toBeUndefined()
    expect(normalizeIp(null)).toBeUndefined()
    expect(normalizeIp('')).toBeUndefined()
    expect(normalizeIp('   ')).toBeUndefined()
    expect(normalizeIp('::ffff:')).toBeUndefined()
  })
})

describe('parseClientIpMode', () => {
  it('只识别 internal-proxy，其余 fail-closed 为 direct', () => {
    expect(parseClientIpMode('internal-proxy')).toBe('internal-proxy')
    expect(parseClientIpMode(' internal-proxy ')).toBe('internal-proxy')
    expect(parseClientIpMode('direct')).toBe('direct')
    expect(parseClientIpMode('public-cdn')).toBe('direct')
    expect(parseClientIpMode('proxy')).toBe('direct')
    expect(parseClientIpMode('1')).toBe('direct')
    expect(parseClientIpMode('')).toBe('direct')
    expect(parseClientIpMode(undefined)).toBe('direct')
  })
})

describe('resolveSourceIp direct', () => {
  it('只取 socket 对端，忽略 XFF 与伪造内部头', () => {
    const request = makeRequest(
      { 'x-forwarded-for': '203.0.113.7', 'x-beecodeai-client-ip': '6.6.6.6' },
      '::ffff:127.0.0.1',
    )
    expect(resolveSourceIp(request, 'direct')).toBe('127.0.0.1')
  })

  it('socket 取不到时返回 undefined', () => {
    expect(resolveSourceIp(makeRequest({}, undefined), 'direct')).toBeUndefined()
  })
})

describe('resolveSourceIp internal-proxy', () => {
  it('取 XFF 最左非空项，并保留内网/Tailscale 地址', () => {
    expect(
      resolveSourceIp(
        makeRequest({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }, '10.0.0.1'),
        'internal-proxy',
      ),
    ).toBe('203.0.113.7')
    expect(
      resolveSourceIp(
        makeRequest({ 'x-forwarded-for': '100.64.5.6' }, '10.0.0.1'),
        'internal-proxy',
      ),
    ).toBe('100.64.5.6')
    expect(
      resolveSourceIp(
        makeRequest({ 'x-forwarded-for': '192.168.1.9' }, '10.0.0.1'),
        'internal-proxy',
      ),
    ).toBe('192.168.1.9')
  })

  it('跳过无效值、空项，并归一 ::ffff:', () => {
    expect(
      resolveSourceIp(
        makeRequest({ 'x-forwarded-for': 'abc, 1.1.1.1' }, '10.0.0.1'),
        'internal-proxy',
      ),
    ).toBe('1.1.1.1')
    expect(
      resolveSourceIp(
        makeRequest({ 'x-forwarded-for': ', 1.1.1.1' }, '10.0.0.1'),
        'internal-proxy',
      ),
    ).toBe('1.1.1.1')
    expect(
      resolveSourceIp(
        makeRequest({ 'x-forwarded-for': '::ffff:1.2.3.4' }, '10.0.0.1'),
        'internal-proxy',
      ),
    ).toBe('1.2.3.4')
    expect(
      resolveSourceIp(makeRequest({ 'x-forwarded-for': '::ffff:' }, '10.0.0.1'), 'internal-proxy'),
    ).toBe('10.0.0.1')
  })

  it('重复头行（类型收窄为数组）取最左', () => {
    expect(
      resolveSourceIp(
        makeRequest({ 'x-forwarded-for': ['1.1.1.1', '2.2.2.2'] }, '10.0.0.1'),
        'internal-proxy',
      ),
    ).toBe('1.1.1.1')
  })

  it('无 XFF 时回落 socket；都取不到返回 undefined', () => {
    expect(resolveSourceIp(makeRequest({}, '::ffff:10.0.0.1'), 'internal-proxy')).toBe('10.0.0.1')
    expect(resolveSourceIp(makeRequest({}, undefined), 'internal-proxy')).toBeUndefined()
  })
})
