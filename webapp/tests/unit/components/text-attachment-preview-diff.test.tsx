import { render, waitFor } from '@testing-library/react'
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

describe('TextAttachmentPreviewContent diff 阅读态', () => {
  beforeEach(() => {
    mockHighlightCode.mockClear()
    mockGetMetadata.mockReset()
    mockReadAccess.mockReset()
  })

  it('diff 预览走 DiffView，不调用 Shiki', async () => {
    renderDiff('--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n- old\n+ new\n')
    await waitFor(() => expect(document.querySelector('.diff-view')).not.toBeNull())
    expect(document.querySelector('.diff-scroll')).not.toBeNull()
    expect(mockHighlightCode).not.toHaveBeenCalled()
  })

  it('超过上限的 diff 退回纯文本，不渲染 DiffView', async () => {
    renderDiff(`--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n+ ${'x'.repeat(200)}\n`)
    await waitFor(() => expect(document.body.textContent).toContain('xxxxx'))
    expect(document.querySelector('.diff-view')).toBeNull()
    expect(mockHighlightCode).not.toHaveBeenCalled()
  })
})
