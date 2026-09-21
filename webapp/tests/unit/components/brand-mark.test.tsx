/**
 * brand-mark.test.tsx — 品牌 mark 契约测试
 *
 * 形状 / viewBox 的单一真源是 docs/logo/source/logo-mark.svg。
 * 这里锁定 viewBox 与路径段数，避免误改回旧标或改坏接入。
 */
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { BrandMark } from '@/components/brand-mark'

describe('BrandMark', () => {
  it('渲染蜜蜂 mark 的 viewBox、currentColor 与 5 段路径', () => {
    const { container } = render(<BrandMark />)
    const svg = container.querySelector('svg')
    expect(svg?.getAttribute('viewBox')).toBe('0 0 800 643')
    expect(svg?.getAttribute('fill')).toBe('currentColor')
    expect(container.querySelectorAll('path')).toHaveLength(5)
  })

  it('支持用 className 传入品牌色（text-brand）', () => {
    const { container } = render(<BrandMark className="text-brand" />)
    expect(container.querySelector('svg')?.getAttribute('class')).toBe('text-brand')
  })
})
