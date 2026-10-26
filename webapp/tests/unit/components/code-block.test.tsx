import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeBlock } from '@/components/markdown/code-block'

const { mockCodeToHtml, mockGetHighlighter } = vi.hoisted(() => ({
  mockCodeToHtml: vi.fn(() => '<pre class="shiki"><code>highlighted</code></pre>'),
  mockGetHighlighter: vi.fn(),
}))
vi.mock('@/lib/shiki', () => ({
  SHIKI_MAX_INPUT_LENGTH: 100,
  getHighlighter: () => {
    mockGetHighlighter()
    return Promise.resolve({
      getLoadedLanguages: () => ['text'],
      codeToHtml: mockCodeToHtml,
    })
  },
  resolveLang: (lang: string) => lang,
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))

describe('CodeBlock 高亮长度上限', () => {
  beforeEach(() => {
    mockCodeToHtml.mockClear()
    mockGetHighlighter.mockClear()
  })

  it('短代码块调用 Shiki 高亮', async () => {
    render(<CodeBlock className="language-text">{'const a = 1'}</CodeBlock>)
    await waitFor(() => expect(mockCodeToHtml).toHaveBeenCalled())
  })

  it('超过上限不调用 Shiki，直接渲染纯文本', async () => {
    render(<CodeBlock className="language-text">{'x'.repeat(200)}</CodeBlock>)
    await waitFor(() => expect(document.body.textContent).toContain('xxxxx'))
    expect(mockCodeToHtml).not.toHaveBeenCalled()
    expect(mockGetHighlighter).not.toHaveBeenCalled()
  })

  it('diff 代码块走 DiffView，不调用 Shiki', () => {
    render(<CodeBlock className="language-diff">{'- old\n+ new'}</CodeBlock>)
    expect(document.querySelector('.diff-view')).not.toBeNull()
    expect(document.querySelector('.diff-row')).not.toBeNull()
    expect(mockCodeToHtml).not.toHaveBeenCalled()
    expect(mockGetHighlighter).not.toHaveBeenCalled()
  })

  it('超长 diff 不渲染 DiffView，退回纯文本', () => {
    render(<CodeBlock className="language-diff">{'+ x\n'.repeat(100)}</CodeBlock>)
    expect(document.querySelector('.diff-view')).toBeNull()
    expect(mockCodeToHtml).not.toHaveBeenCalled()
    expect(mockGetHighlighter).not.toHaveBeenCalled()
  })
})
