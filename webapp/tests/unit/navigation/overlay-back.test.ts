import { describe, expect, it, vi } from 'vitest'
import { consumeOverlayBack, pushOverlayBackHandler } from '@/navigation/overlay-back'

describe('overlay back handlers', () => {
  it('reports no overlay when the registry is empty', () => {
    expect(consumeOverlayBack()).toBe(false)
  })

  it('consumes the most recently registered handler first', () => {
    const first = vi.fn()
    const second = vi.fn()
    const removeFirst = pushOverlayBackHandler(first)
    const removeSecond = pushOverlayBackHandler(second)

    expect(consumeOverlayBack()).toBe(true)
    expect(second).toHaveBeenCalledOnce()
    expect(first).not.toHaveBeenCalled()

    removeSecond()
    removeFirst()
    expect(consumeOverlayBack()).toBe(false)
  })

  it('ignores double unregistration', () => {
    const handler = vi.fn()
    const remove = pushOverlayBackHandler(handler)
    remove()
    remove()

    expect(consumeOverlayBack()).toBe(false)
    expect(handler).not.toHaveBeenCalled()
  })
})
