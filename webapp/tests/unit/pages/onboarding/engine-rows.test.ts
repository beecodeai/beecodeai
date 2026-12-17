import { describe, expect, it } from 'vitest'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import {
  isLoggedIn,
  sortEngineRows,
  stateLabel,
  subtitle,
  toEngineRow,
} from '@/pages/onboarding/engine-rows'

function runtimeItem(overrides: Partial<RuntimeInfo> = {}): RuntimeInfo {
  return {
    type: 'antigravity',
    supportsBuiltinModels: true,
    included: true,
    execution: 'externalProduct',
    deliveryLevel: 'required',
    registered: true,
    availability: 'available',
    installable: true,
    installing: false,
    ...overrides,
  }
}

describe('Google Antigravity 引擎行状态', () => {
  it('已安装未登录：状态「已安装」，提示选它后登录或填 Key', () => {
    const row = toEngineRow(
      runtimeItem({ login: { state: 'none', accountName: null }, credential: null }),
    )
    expect(row.label).toBe('Google Antigravity')
    expect(isLoggedIn(row)).toBe(false)
    expect(stateLabel(row)).toBe('已安装')
    expect(subtitle(row)).toBe('选它后登录或填 Key')
  })

  it('已登录（login 字段）：状态「已登录」，默认模型', () => {
    const row = toEngineRow(
      runtimeItem({
        login: { state: 'logged-in', accountName: 'tester@example.com' },
        credential: null,
      }),
    )
    expect(isLoggedIn(row)).toBe(true)
    expect(stateLabel(row)).toBe('已登录')
    expect(subtitle(row)).toBe('默认模型')
  })

  it('待安装：状态「待安装」，提示选它后自动安装', () => {
    const row = toEngineRow(
      runtimeItem({
        availability: 'unavailable',
        unavailableReason: 'antigravity 未安装',
      }),
    )
    expect(row.installed).toBe(false)
    expect(stateLabel(row)).toBe('待安装')
    expect(subtitle(row)).toBe('选它后自动安装')
  })

  it('已配置：状态「已配置」，副标题显示模型', () => {
    const row = toEngineRow(
      runtimeItem({
        credential: {
          state: 'configured',
          origin: 'config',
          modelId: 'gemini-4-neon',
          modelApi: 'google.generative-ai',
          baseUrl: 'https://gemini.example.test',
          canFetchKey: true,
        },
      }),
    )
    expect(stateLabel(row)).toBe('已配置')
    expect(subtitle(row)).toBe('gemini-4-neon')
  })

  it('排序：已登录排在已安装之前', () => {
    const loggedIn = toEngineRow(
      runtimeItem({ login: { state: 'logged-in', accountName: 'tester@example.com' } }),
    )
    const installed = toEngineRow(runtimeItem({ type: 'pi', login: undefined }))
    const sorted = sortEngineRows([installed, loggedIn])
    expect(sorted.map((row) => row.type)).toEqual(['antigravity', 'pi'])
  })
})
