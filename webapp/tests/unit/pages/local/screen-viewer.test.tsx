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
    expect(screen.getByText('先等设备控制自动重试；一直连不上可重新配对。')).toBeInTheDocument()
    expect(mocks.startViewer).not.toHaveBeenCalled()
  })

  it('有画面时返回流地址，用 video 直连播放', async () => {
    mocks.viewerStatus.mockResolvedValue(available)
    render(<ScreenViewer source="screen" onClose={() => undefined} />)

    const video = await waitFor(() => {
      const element = document.querySelector('video')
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
    render(<ScreenViewer source="screen" onClose={() => undefined} />)

    const video = await waitFor(() => {
      const element = document.querySelector('video')
      expect(element).not.toBeNull()
      return element as HTMLVideoElement
    })
    fireEvent.playing(video)
    fireEvent.ended(video)

    expect(await screen.findByText('现在没有画面')).toBeInTheDocument()
    expect(screen.queryByText('画面没有连上')).toBeNull()
  })

  it('流断了但源还在：自动重连到新流，不显示错误', async () => {
    mocks.viewerStatus.mockResolvedValue(available)
    mocks.startViewer
      .mockResolvedValueOnce('http://example.test/api/screen/stream?ticket=one')
      .mockResolvedValue('http://example.test/api/screen/stream?ticket=two')
    render(<ScreenViewer source="screen" onClose={() => undefined} />)

    const video = await waitFor(() => {
      const element = document.querySelector('video')
      expect(element).not.toBeNull()
      return element as HTMLVideoElement
    })
    expect(video.getAttribute('src')).toBe('http://example.test/api/screen/stream?ticket=one')
    fireEvent.playing(video)
    fireEvent.ended(video)

    // 尺寸换掉会重建实例、流断开；查看器自己重连到新流，不需要用户点重试。
    await waitFor(() => expect(mocks.startViewer).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(document.querySelector('video')?.getAttribute('src')).toBe(
        'http://example.test/api/screen/stream?ticket=two',
      ),
    )
    expect(screen.queryByText('画面没有连上')).toBeNull()
  })

  it('流反复「刚拿到就结束」到上限后进错误态，不无限重连', async () => {
    mocks.viewerStatus.mockResolvedValue(available)
    mocks.startViewer.mockImplementation(
      async () => `http://example.test/api/screen/stream?ticket=${Math.random()}`,
    )
    render(<ScreenViewer source="browser" onClose={() => undefined} />)

    const first = await waitFor(() => {
      const element = document.querySelector('video')
      expect(element).not.toBeNull()
      return element as HTMLVideoElement
    })
    fireEvent.playing(first)

    // 每次断流都会重连拿到新流，但新流马上又结束；到上限后直接进错误态。
    for (let round = 0; round < 6; round++) {
      const current = await waitFor(() => {
        const element = document.querySelector('video')
        if (!element) throw new Error('no video yet')
        return element as HTMLVideoElement
      })
      fireEvent.playing(current)
      fireEvent.ended(current)
      if (screen.queryByText('画面没有连上')) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }

    expect(await screen.findByText('画面没有连上', {}, { timeout: 5000 })).toBeInTheDocument()
    // 上限之内，不能无限重建编码器。
    expect(mocks.startViewer.mock.calls.length).toBeLessThanOrEqual(6)
  })

  it('流活过健康期后计数清零，再次断流能正常重连', async () => {
    vi.useFakeTimers()
    try {
      mocks.viewerStatus.mockResolvedValue(available)
      mocks.startViewer
        .mockResolvedValueOnce('http://example.test/api/screen/stream?ticket=one')
        .mockResolvedValue('http://example.test/api/screen/stream?ticket=two')
      render(<ScreenViewer source="browser" onClose={() => undefined} />)
      await vi.advanceTimersByTimeAsync(50)
      const video = document.querySelector('video') as HTMLVideoElement
      expect(video).not.toBeNull()
      fireEvent.playing(video)

      // 静止页面没有新帧但流是开着的：过了健康期不应主动重连。
      await vi.advanceTimersByTimeAsync(12_000)
      expect(mocks.startViewer).toHaveBeenCalledTimes(1)

      // 真的断流（ended）后仍能重连到新流。
      fireEvent.ended(video)
      await vi.advanceTimersByTimeAsync(2000)
      expect(mocks.startViewer.mock.calls.length).toBeGreaterThanOrEqual(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('deviceControl 变化后（effect 重跑）断流仍能自动重连', async () => {
    mocks.viewerStatus.mockResolvedValue(available)
    mocks.startViewer
      .mockResolvedValueOnce('http://example.test/api/screen/stream?ticket=one')
      .mockResolvedValue('http://example.test/api/screen/stream?ticket=two')
    const { rerender } = render(
      <ScreenViewer
        source="screen"
        deviceControl={{ deviceState: 'connected', screenState: 'on' }}
        onClose={() => undefined}
      />,
    )

    const video = await waitFor(() => {
      const element = document.querySelector('video')
      expect(element).not.toBeNull()
      return element as HTMLVideoElement
    })
    fireEvent.playing(video)

    // 设备状态一变，load 的依赖变化 → effect cleanup 后重跑；closedRef 必须复位，否则下面的断流会永远停在 loading。
    rerender(
      <ScreenViewer
        source="screen"
        deviceControl={{ deviceState: 'connected', screenState: 'on', detail: 'changed' }}
        onClose={() => undefined}
      />,
    )
    await waitFor(() => expect(document.querySelector('video')).not.toBeNull())
    const afterRerender = document.querySelector('video') as HTMLVideoElement
    fireEvent.playing(afterRerender)
    fireEvent.ended(afterRerender)

    await waitFor(() => expect(mocks.startViewer.mock.calls.length).toBeGreaterThanOrEqual(3))
    await waitFor(() => expect(document.querySelector('video')?.getAttribute('src')).toBeTruthy())
    // 重连到新流后画面正常开始播，不会停在 loading。
    fireEvent.playing(document.querySelector('video') as HTMLVideoElement)
    await waitFor(() => expect(screen.queryByText('正在连接画面')).toBeNull())
    expect(screen.queryByText('画面没有连上')).toBeNull()
  })

  it('断流后状态读不到、取流也失败：按源已关闭回空态，不报错', async () => {
    mocks.viewerStatus.mockResolvedValueOnce(available).mockRejectedValue(new Error('boom'))
    mocks.startViewer
      .mockResolvedValueOnce('http://example.test/api/screen/stream?ticket=one')
      .mockRejectedValue(new Error('boom'))
    render(<ScreenViewer source="browser" onClose={() => undefined} />)

    const video = await waitFor(() => {
      const element = document.querySelector('video')
      expect(element).not.toBeNull()
      return element as HTMLVideoElement
    })
    fireEvent.playing(video)
    fireEvent.ended(video)

    // 重连预算用完（10 × 500ms）才判定源没了：这里等它走完。
    expect(await screen.findByText('现在没有画面', {}, { timeout: 9000 })).toBeInTheDocument()
    expect(screen.queryByText('画面没有连上')).toBeNull()
  }, 15000)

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
