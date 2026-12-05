import { render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useVisualViewportHeight } from '@/hooks/use-visual-viewport-height'

function Probe() {
  useVisualViewportHeight()
  return null
}

function setViewportHeight(height: number | undefined) {
  if (height === undefined) {
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: undefined })
    return
  }
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      height,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    },
  })
}

function appHeight() {
  return document.documentElement.style.getPropertyValue('--app-height')
}

describe('useVisualViewportHeight', () => {
  afterEach(() => {
    document.documentElement.style.removeProperty('--app-height')
    setViewportHeight(undefined)
  })

  it('正常高度写进 --app-height', () => {
    setViewportHeight(720)
    render(<Probe />)
    expect(appHeight()).toBe('720px')
  })

  it('报 0 时不写，页面不会塌成 0 高', () => {
    setViewportHeight(720)
    render(<Probe />)
    expect(appHeight()).toBe('720px')

    setViewportHeight(0)
    window.dispatchEvent(new Event('resize'))
    expect(appHeight()).toBe('720px')
  })

  it('从 0 恢复到正常高度后继续跟随', () => {
    setViewportHeight(0)
    render(<Probe />)
    expect(appHeight()).toBe('')

    setViewportHeight(640)
    window.dispatchEvent(new Event('resize'))
    expect(appHeight()).toBe('640px')
  })

  it('没有 visualViewport 时回落 innerHeight', () => {
    setViewportHeight(undefined)
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 555 })
    render(<Probe />)
    expect(appHeight()).toBe('555px')
  })
})
