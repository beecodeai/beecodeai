import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ShikiCodeBlock } from '@/components/chat/file-tool-views'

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
  highlightCode: (code: string) => {
    if (code.length > 100) return Promise.resolve(null)
    mockGetHighlighter()
    return Promise.resolve(mockCodeToHtml())
  },
  guessLangFromPath: () => 'text',
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))

describe('ShikiCodeBlock 高亮长度上限', () => {
  beforeEach(() => {
    mockCodeToHtml.mockClear()
    mockGetHighlighter.mockClear()
  })

  it('短内容调用 Shiki 高亮', async () => {
    render(<ShikiCodeBlock code={'const a = 1'} lang="text" />)
    await waitFor(() => expect(mockCodeToHtml).toHaveBeenCalled())
  })

  it('超过上限不调用 Shiki，直接渲染纯文本', async () => {
    render(<ShikiCodeBlock code={'x'.repeat(200)} lang="text" />)
    await waitFor(() => expect(document.body.textContent).toContain('xxxxx'))
    expect(mockCodeToHtml).not.toHaveBeenCalled()
    expect(mockGetHighlighter).not.toHaveBeenCalled()
  })
})
