import { render, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { MarkdownContent } from '@/components/markdown/markdown-content'

const fence = [
  '~~~diff',
  '--- a/x',
  '+++ b/x',
  '@@ -1,1 +1,1 @@',
  '-a',
  '# 说明',
  '+b',
  '~~~',
].join('\n')

describe('MarkdownContent diff 围栏', () => {
  it('默认阅读模式，切换按钮存在', async () => {
    const { container } = render(<MarkdownContent content={fence} />)
    await waitFor(() => expect(container.querySelector('.diff-review')).not.toBeNull())
    expect(container.querySelector('.diff-view')).toBeNull()
    expect(container.querySelector('.diff-review-note')?.textContent).toContain('说明')
    expect(container.textContent).toContain('原文')
  })

  it('只读页面仍按阅读模式渲染', async () => {
    const { container } = render(<MarkdownContent content={fence} readonly />)
    await waitFor(() => expect(container.querySelector('.diff-review')).not.toBeNull())
    expect(container.querySelector('.diff-review-note')?.textContent).toContain('说明')
  })

  it('流式只渲染原文，没有切换', async () => {
    const { container } = render(<MarkdownContent content={fence} isStreaming />)
    await waitFor(() => expect(container.querySelector('.diff-source')).not.toBeNull(), {
      timeout: 5000,
    })
    expect(container.querySelector('.diff-review')).toBeNull()
    expect(container.textContent).not.toContain('阅读')
    expect(container.textContent).not.toContain('原文')
  })
})
