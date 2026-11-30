import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RRuleBuilder } from '@/components/tasks/rrule-builder/rrule-builder'

function mockDesktopViewport() {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === '(min-width: 768px)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

describe('RRuleBuilder', () => {
  beforeEach(() => {
    mockDesktopViewport()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    Reflect.deleteProperty(window, 'matchMedia')
  })

  it('desktop mask click does not discard the draft rule', async () => {
    const onClose = vi.fn()
    render(<RRuleBuilder open initialValue={null} onClose={onClose} onConfirm={vi.fn()} />)
    // Radix 的 outside 监听在挂载后 setTimeout(0) 才注册。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    expect(onClose).not.toHaveBeenCalled()
  })

  it('desktop X still closes the builder', () => {
    const onClose = vi.fn()
    render(<RRuleBuilder open initialValue={null} onClose={onClose} onConfirm={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalled()
  })
})
