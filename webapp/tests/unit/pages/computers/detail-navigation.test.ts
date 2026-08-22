/**
 * 电脑/资源页导航纯逻辑单测
 *
 * 测试意图：returnTo 只接受站内绝对路径，防开放重定向；
 * 无合法 returnTo 时回退到调用方指定的默认目标。
 */

import { describe, expect, it } from 'vitest'
import { resolveBackTarget } from '@/pages/computers/detail-navigation'

describe('resolveBackTarget', () => {
  it('有站内 returnTo 时返回它', () => {
    expect(resolveBackTarget({ returnTo: '/home' }, '/resources')).toBe('/home')
  })

  it('无 state 时回退到指定默认目标', () => {
    expect(resolveBackTarget(null, '/resources')).toBe('/resources')
    expect(resolveBackTarget(undefined, '/computers')).toBe('/computers')
  })

  it('非字符串或非站内路径一律回退，不透出外部地址', () => {
    expect(resolveBackTarget({ returnTo: 'https://evil.example' }, '/resources')).toBe('/resources')
    expect(resolveBackTarget({ returnTo: '//evil.example' }, '/resources')).toBe('/resources')
    expect(resolveBackTarget({ returnTo: 42 }, '/resources')).toBe('/resources')
    expect(resolveBackTarget({ justCreated: true }, '/resources')).toBe('/resources')
  })
})
