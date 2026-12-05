import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SvgPreviewModal } from '@/components/chat/svg-preview-modal'
import { consumeOverlayBack } from '@/navigation/overlay-back'

const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" /></svg>'

afterEach(() => {
  cleanup()
  while (consumeOverlayBack()) {
    // 覆盖层注册表是模块级单例，用例之间必须清空。
  }
})

describe('SvgPreviewModal', () => {
  it('有可访问名称，X 关闭', () => {
    const onClose = vi.fn()
    render(<SvgPreviewModal svgContent={svg} onClose={onClose} />)

    expect(screen.getByRole('dialog')).toHaveAccessibleName('图表预览')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Android 返回键关闭预览；关闭后注销', () => {
    const onClose = vi.fn()
    const { rerender } = render(<SvgPreviewModal svgContent={svg} onClose={onClose} />)

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    rerender(<SvgPreviewModal svgContent={null} onClose={onClose} />)
    expect(consumeOverlayBack()).toBe(false)
  })
})
