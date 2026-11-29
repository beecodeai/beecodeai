import { fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const handlers: Array<() => void> = []

vi.mock('@/navigation/overlay-back', () => ({
  pushOverlayBackHandler: (handler: () => void) => {
    handlers.push(handler)
    return () => {
      const index = handlers.indexOf(handler)
      if (index >= 0) handlers.splice(index, 1)
    }
  },
}))

import { ImageAnnotation } from '@/components/tasks/image-annotation'

function renderAnnotation(onClose: () => void) {
  return render(
    <ImageAnnotation
      src="data:image/png;base64,iVBORw0KGgo="
      title="图片标注"
      onClose={onClose}
      onStrokeCountChange={vi.fn()}
    />,
  )
}

describe('ImageAnnotation 返回键', () => {
  afterEach(() => {
    handlers.length = 0
    vi.restoreAllMocks()
  })

  it('Android 返回只关闭标注', () => {
    const onClose = vi.fn()
    const { unmount } = renderAnnotation(onClose)

    expect(handlers).toHaveLength(1)
    handlers[0]()
    expect(onClose).toHaveBeenCalledTimes(1)

    unmount()
    expect(handlers).toHaveLength(0)
  })

  it('Esc 只退标注，不冒泡给预览', () => {
    const onClose = vi.fn()
    const previewEsc = vi.fn()
    window.addEventListener('keydown', previewEsc)
    renderAnnotation(onClose)

    // 真实事件从标注内容冒泡到 window；窗口捕获先停掉，预览的冒泡监听收不到。
    fireEvent.keyDown(document.body, { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(previewEsc).not.toHaveBeenCalled()
    window.removeEventListener('keydown', previewEsc)
  })
})
