import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ZoomControls } from '@/components/attachment-preview/zoom-controls'

const baseProps = {
  scale: 1,
  maxScale: 12.86,
  nativeScale: 12.86,
  onZoomIn: () => {},
  onZoomOut: () => {},
  onFit: () => {},
  onActualSize: () => {},
}

describe('ZoomControls', () => {
  it('显示相对原图的比例，适应窗口时缩小不可用', () => {
    render(<ZoomControls {...baseProps} />)
    expect(screen.getByLabelText('缩放比例')).toHaveTextContent('8%')
    expect(screen.getByLabelText('缩小')).toBeDisabled()
    expect(screen.getByLabelText('放大')).toBeEnabled()
  })

  it('放大 / 缩小 / 适应窗口 / 实际大小都回调给调用方', () => {
    const onZoomIn = vi.fn()
    const onZoomOut = vi.fn()
    const onFit = vi.fn()
    const onActualSize = vi.fn()
    render(
      <ZoomControls
        {...baseProps}
        scale={2}
        onZoomIn={onZoomIn}
        onZoomOut={onZoomOut}
        onFit={onFit}
        onActualSize={onActualSize}
      />,
    )
    fireEvent.click(screen.getByLabelText('放大'))
    fireEvent.click(screen.getByLabelText('缩小'))
    expect(onZoomIn).toHaveBeenCalledTimes(1)
    expect(onZoomOut).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByLabelText('缩放比例'))
    fireEvent.click(screen.getByText('适应窗口'))
    expect(onFit).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByLabelText('缩放比例'))
    fireEvent.click(screen.getByText('实际大小（100%）'))
    expect(onActualSize).toHaveBeenCalledTimes(1)
  })

  it('放到原图 1:1 后放大不可用', () => {
    render(<ZoomControls {...baseProps} scale={12.86} />)
    expect(screen.getByLabelText('缩放比例')).toHaveTextContent('100%')
    expect(screen.getByLabelText('放大')).toBeDisabled()
    expect(screen.getByLabelText('缩小')).toBeEnabled()
  })

  it('小图适应窗口就是 100%，还能继续放大', () => {
    render(<ZoomControls {...baseProps} scale={1} maxScale={4} nativeScale={1} />)
    expect(screen.getByLabelText('缩放比例')).toHaveTextContent('100%')
    expect(screen.getByLabelText('缩小')).toBeDisabled()
    expect(screen.getByLabelText('放大')).toBeEnabled()
  })
})
