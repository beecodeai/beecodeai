import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DiffBlock } from '@/components/markdown/diff-block'

const { mockHighlight, mockCopy } = vi.hoisted(() => ({
  mockHighlight: vi.fn(() => Promise.resolve('<pre class="shiki"><code>source</code></pre>')),
  mockCopy: vi.fn(),
}))
vi.mock('@/lib/shiki', () => ({
  SHIKI_MAX_INPUT_LENGTH: 100,
  highlightCode: mockHighlight,
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mockCopy, copied: false }),
}))

const smallDiff = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1,1 +1,1 @@',
  '-old',
  '+new',
].join('\n')

describe('DiffBlock', () => {
  beforeEach(() => {
    mockHighlight.mockClear()
    mockCopy.mockClear()
  })

  it('默认阅读模式，块头 阅读/原文 切换，复制源码', async () => {
    const { container } = render(<DiffBlock source={smallDiff} />)
    expect(container.querySelector('.diff-review')).not.toBeNull()
    expect(container.querySelector('.diff-review-row')).not.toBeNull()
    expect(screen.getByRole('button', { name: '阅读' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '原文' }))
    await waitFor(() => expect(container.querySelector('.diff-source')).not.toBeNull())
    expect(mockHighlight).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '阅读' }))
    await waitFor(() => expect(container.querySelector('.diff-review')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '复制源码' }))
    expect(mockCopy).toHaveBeenCalledWith(smallDiff)
  })

  it('流式只显示原文，没有切换', async () => {
    const { container } = render(<DiffBlock source={smallDiff} isStreaming />)
    await waitFor(() => expect(container.querySelector('.diff-source')).not.toBeNull())
    expect(container.querySelector('.diff-review')).toBeNull()
    expect(screen.queryByRole('button', { name: '阅读' })).toBeNull()
    expect(screen.queryByRole('button', { name: '原文' })).toBeNull()
  })

  it('combined 只原文 + 提示，无切换', async () => {
    const { container } = render(
      <DiffBlock source={'diff --cc a/x\n@@@ -1,1 -1,1 +1,1 @@@\n- a\n+ b'} />,
    )
    expect(screen.getByText('组合 diff，按原文显示')).not.toBeNull()
    await waitFor(() => expect(container.querySelector('.diff-source')).not.toBeNull())
    expect(screen.queryByRole('button', { name: '原文' })).toBeNull()
  })

  it('计数异常只原文 + 提示，无切换', async () => {
    const { container } = render(<DiffBlock source={'@@ -1,2 +1,2 @@\n-a\n'} />)
    expect(screen.getByText('无法解析，按原文显示')).not.toBeNull()
    await waitFor(() => expect(container.querySelector('.diff-source')).not.toBeNull())
    expect(screen.queryByRole('button', { name: '原文' })).toBeNull()
  })

  it('超长纯文本，不调用 Shiki', () => {
    const source = '+x\n'.repeat(60)
    const { container } = render(<DiffBlock source={source} />)
    expect(screen.getByText('内容较大，已按纯文本显示')).not.toBeNull()
    expect(container.querySelector('pre')?.textContent).toContain('+x')
    expect(mockHighlight).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '阅读' })).toBeNull()
  })
})
