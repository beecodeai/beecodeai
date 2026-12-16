import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TextAttachmentPreviewContent } from '@/components/attachment-preview/text-attachment-preview-content'

const { mockHighlightCode } = vi.hoisted(() => ({
  mockHighlightCode: vi.fn(() =>
    Promise.resolve('<pre class="shiki"><code>highlighted</code></pre>'),
  ),
}))
vi.mock('@/lib/shiki', () => ({
  SHIKI_MAX_INPUT_LENGTH: 100,
  guessPreviewLang: () => 'diff',
  highlightCode: mockHighlightCode,
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))
vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))

const { mockGetMetadata, mockReadAccess } = vi.hoisted(() => ({
  mockGetMetadata: vi.fn(),
  mockReadAccess: vi.fn(),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      createAccessUrl: async () => 'https://server.test/api/file/access/x',
      getMetadata: mockGetMetadata,
      readAccess: mockReadAccess,
    },
    pullRequest: { resolveLinks: vi.fn().mockResolvedValue({ items: [] }) },
  }),
}))

function renderDiff(content: string) {
  mockGetMetadata.mockResolvedValue({
    mediaType: 'text/plain',
    sizeBytes: content.length,
    filename: 'sample.diff',
  })
  mockReadAccess.mockResolvedValue(new Response(content))
  return render(
    <TextAttachmentPreviewContent
      contentWidth="full"
      target={{
        kind: 'text',
        filename: 'sample.diff',
        typeFilename: 'sample.diff',
        attachmentSrc: 'mention://attachment/1.diff',
      }}
      onClose={vi.fn()}
    />,
  )
}

const withNote = ['--- a/x', '+++ b/x', '@@ -1,1 +1,1 @@', '-a', '# 改动 1', '+b'].join('\n')

describe('TextAttachmentPreviewContent diff 阅读态', () => {
  beforeEach(() => {
    mockHighlightCode.mockClear()
    mockGetMetadata.mockReset()
    mockReadAccess.mockReset()
  })

  it('默认阅读模式，不调用 Shiki；菜单可切原文', async () => {
    const { container } = renderDiff(withNote)
    await waitFor(() => expect(container.querySelector('.diff-review')).not.toBeNull())
    expect(container.querySelector('.diff-view')).toBeNull()
    expect(container.querySelector('.diff-review-note')?.textContent).toContain('改动 1')
    expect(mockHighlightCode).not.toHaveBeenCalled()

    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('原文模式'))
    await waitFor(() => expect(container.querySelector('.diff-source')).not.toBeNull())
    expect(mockHighlightCode).toHaveBeenCalled()
  })

  it('超过上限的 diff 退回纯文本，不渲染阅读/原文切换，开启换行仍保留滚动容器', async () => {
    const content = `--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n+ ${'x'.repeat(200)}\n`
    const { container } = renderDiff(content)
    await waitFor(() => expect(screen.getByText('内容较大，已按纯文本显示')).not.toBeNull())
    expect(container.querySelector('.diff-review')).toBeNull()
    const pre = container.querySelector('pre')
    expect(pre?.className).toContain('overflow-auto')
    expect(pre?.className).toContain('whitespace-pre')

    fireEvent.click(screen.getByLabelText('更多操作'))
    expect(screen.queryByText('阅读模式')).toBeNull()
    fireEvent.click(await screen.findByText('自动换行'))
    await waitFor(() => {
      const wrapped = container.querySelector('pre')
      expect(wrapped?.className).toContain('whitespace-pre-wrap')
      expect(wrapped?.className).toContain('overflow-auto')
    })
    expect(mockHighlightCode).not.toHaveBeenCalled()
  })

  it('计数异常也按内容渲染：无提示，可切阅读/原文', async () => {
    const { container } = renderDiff('@@ -1,2 +1,2 @@\n-a\n')
    await waitFor(() => expect(container.querySelector('.diff-review')).not.toBeNull())
    expect(screen.queryByText('无法解析，按原文显示')).toBeNull()
    fireEvent.click(screen.getByLabelText('更多操作'))
    expect(screen.getByText('阅读模式')).not.toBeNull()
    expect(screen.getByText('原文模式')).not.toBeNull()
  })
})
