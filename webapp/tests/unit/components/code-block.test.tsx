import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeBlock } from '@/components/markdown/code-block'

const { mockHighlightCode } = vi.hoisted(() => ({
  mockHighlightCode: vi.fn((_code: string) =>
    Promise.resolve('<pre class="shiki"><code>highlighted</code></pre>'),
  ),
}))
vi.mock('@/lib/shiki', () => ({
  SHIKI_MAX_INPUT_LENGTH: 100,
  highlightCode: (code: string) => mockHighlightCode(code),
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))

describe('CodeBlock 高亮长度上限', () => {
  beforeEach(() => {
    mockHighlightCode.mockClear()
  })

  it('短代码块调用 Shiki 高亮', async () => {
    render(<CodeBlock className="language-text">{'const a = 1'}</CodeBlock>)
    await waitFor(() => expect(mockHighlightCode).toHaveBeenCalled())
  })

  it('超过上限不调用 Shiki，直接渲染纯文本', async () => {
    render(<CodeBlock className="language-text">{'x'.repeat(200)}</CodeBlock>)
    await waitFor(() => expect(document.body.textContent).toContain('xxxxx'))
    expect(mockHighlightCode).not.toHaveBeenCalled()
  })
})
