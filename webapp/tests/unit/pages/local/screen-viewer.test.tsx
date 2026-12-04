import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  viewerStatus: vi.fn(),
  startViewer: vi.fn(),
  stopViewer: vi.fn(),
}))

vi.mock('@/services/local-runtime', () => ({
  localRuntime: {
    viewerStatus: mocks.viewerStatus,
    startViewer: mocks.startViewer,
    stopViewer: mocks.stopViewer,
  },
}))

import { ScreenViewer } from '@/pages/local/screen-viewer'

const available = {
  deviceState: 'connected',
  screenState: 'on',
  browserState: 'running',
}

describe('画面查看器', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.startViewer.mockResolvedValue('http://example.test/api/screen/stream?ticket=abc')
    mocks.stopViewer.mockResolvedValue(undefined)
  })

  it('没有画面时也能打开，空态给原因且不再向原生要流', async () => {
    mocks.viewerStatus.mockResolvedValue({
      deviceState: 'disconnected',
      screenState: 'off',
      browserState: 'idle',
    })
    render(<ScreenViewer source="screen" onClose={() => undefined} />)

    expect(await screen.findByText('现在没有画面')).toBeInTheDocument()
    expect(screen.getByText('先在上一行点「检测」。')).toBeInTheDocument()
    expect(mocks.startViewer).not.toHaveBeenCalled()
  })

  it('有画面时返回流地址，用 video 直连播放', async () => {
    mocks.viewerStatus.mockResolvedValue(available)
    const { container } = render(<ScreenViewer source="screen" onClose={() => undefined} />)

    const video = await waitFor(() => {
      const element = container.querySelector('video')
      expect(element).not.toBeNull()
      return element as HTMLVideoElement
    })
    expect(video.getAttribute('src')).toBe('http://example.test/api/screen/stream?ticket=abc')
    expect(video.autoplay).toBe(true)
    expect(video.muted).toBe(true)
    expect(video.hasAttribute('playsinline')).toBe(true)
  })

  it('取流失败显示「画面没有连上」，重试再要一次', async () => {
    mocks.viewerStatus.mockResolvedValue(available)
    mocks.startViewer.mockRejectedValueOnce(new Error('boom'))
    render(<ScreenViewer source="screen" onClose={() => undefined} />)

    expect(await screen.findByText('画面没有连上')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(mocks.startViewer).toHaveBeenCalledTimes(2))
  })

  it('流断了但源已关闭：回空态，不显示错误', async () => {
    mocks.viewerStatus
      .mockResolvedValueOnce(available)
      .mockResolvedValue({ deviceState: 'connected', screenState: 'off', browserState: 'idle' })
    const { container } = render(<ScreenViewer source="screen" onClose={() => undefined} />)

    const video = await waitFor(() => {
      const element = container.querySelector('video')
      expect(element).not.toBeNull()
      return element as HTMLVideoElement
    })
    fireEvent.playing(video)
    fireEvent.ended(video)

    expect(await screen.findByText('现在没有画面')).toBeInTheDocument()
    expect(screen.queryByText('画面没有连上')).toBeNull()
  })

  it('流断了但源还在：显示错误和重试', async () => {
    mocks.viewerStatus.mockResolvedValue(available)
    const { container } = render(<ScreenViewer source="screen" onClose={() => undefined} />)

    const video = await waitFor(() => {
      const element = container.querySelector('video')
      expect(element).not.toBeNull()
      return element as HTMLVideoElement
    })
    fireEvent.playing(video)
    fireEvent.ended(video)

    expect(await screen.findByText('画面没有连上')).toBeInTheDocument()
  })

  it('断流后状态读不到：按源已关闭回空态，不报错', async () => {
    mocks.viewerStatus.mockResolvedValueOnce(available).mockRejectedValue(new Error('boom'))
    const { container } = render(<ScreenViewer source="browser" onClose={() => undefined} />)

    const video = await waitFor(() => {
      const element = container.querySelector('video')
      expect(element).not.toBeNull()
      return element as HTMLVideoElement
    })
    fireEvent.playing(video)
    fireEvent.ended(video)

    expect(await screen.findByText('现在没有画面')).toBeInTheDocument()
    expect(screen.queryByText('画面没有连上')).toBeNull()
  })

  it('关闭时停掉编码并回调关闭', async () => {
    mocks.viewerStatus.mockResolvedValue(available)
    const onClose = vi.fn()
    render(<ScreenViewer source="screen" onClose={onClose} />)

    await waitFor(() => expect(mocks.startViewer).toHaveBeenCalledTimes(1))
    fireEvent.click(await screen.findByRole('button', { name: '关闭预览' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(mocks.stopViewer).toHaveBeenCalledWith('screen'))
  })
})
