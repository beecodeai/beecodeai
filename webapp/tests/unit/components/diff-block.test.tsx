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

  it('默认阅读模式，块头 阅读/原文 切换，复制', async () => {
    const { container } = render(<DiffBlock source={smallDiff} />)
    expect(container.querySelector('.diff-review')).not.toBeNull()
    expect(container.querySelector('.diff-review-row')).not.toBeNull()
    // 卡片头不再有写死的 "diff" 类型标签
    expect(screen.queryByText('diff')).toBeNull()
    expect(screen.getByRole('button', { name: '阅读' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '原文' }))
    await waitFor(() => expect(container.querySelector('.diff-source')).not.toBeNull())
    expect(mockHighlight).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '阅读' }))
    await waitFor(() => expect(container.querySelector('.diff-review')).not.toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    expect(mockCopy).toHaveBeenCalledWith(smallDiff)
  })

  it('combined 只原文 + 提示，切换锁定在原文', async () => {
    const { container } = render(
      <DiffBlock source={'diff --cc a/x\n@@@ -1,1 -1,1 +1,1 @@@\n- a\n+ b'} />,
    )
    expect(screen.getByText('组合 diff，按原文显示')).not.toBeNull()
    await waitFor(() => expect(container.querySelector('.diff-source')).not.toBeNull())
    expect(screen.getByRole('button', { name: '阅读' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '原文' }).getAttribute('aria-pressed')).toBe('true')
  })

  it('计数异常也按内容渲染：无提示、阅读可用、行号用声明值', async () => {
    const { container } = render(<DiffBlock source={'@@ -1,2 +1,2 @@\n-a\n'} />)
    expect(container.querySelector('.diff-review')).not.toBeNull()
    expect(screen.queryByText('无法解析，按原文显示')).toBeNull()
    expect(screen.getByRole('button', { name: '阅读' }).getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('.diff-review-hunk-header')?.textContent).toContain('旧 1-2')
  })

  it('默认不换行，点击自动换行后内容可折行', () => {
    const { container } = render(<DiffBlock source={smallDiff} />)
    const toggle = screen.getByRole('button', { name: '自动换行' })
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector('.diff-review')?.className).toContain('overflow-x-auto')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('.diff-review')?.className).toContain('overflow-x-hidden')
    expect(container.querySelector('.diff-review-text')?.className).toContain('whitespace-pre-wrap')
  })

  it('超长纯文本，不调用 Shiki', () => {
    const source = '+x\n'.repeat(60)
    const { container } = render(<DiffBlock source={source} />)
    expect(screen.getByText('内容较大，已按纯文本显示')).not.toBeNull()
    expect(container.querySelector('pre')?.textContent).toContain('+x')
    expect(mockHighlight).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '阅读' })).toBeDisabled()
  })
})
