import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TextAttachmentPreviewContent } from '@/components/attachment-preview/text-attachment-preview-content'

/**
 * 桌面文本预览的正文宽度：48rem（`max-w-3xl`，与 FullscreenSheet 的 readable 档一致），
 * 落在内容组件上，所以整屏层（创建任务 / 聊天）和面板内层（任务对话）表现一致。
 * 手机宽度小于 48rem，约束不生效。
 */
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
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))
vi.mock('@/plugins/file-download', () => ({ enqueueDownload: vi.fn() }))

const markdown = [
  '# 盘点说明',
  '',
  '差异 3 项，缺件 3 件，待复核。',
  '',
  '- A-102 轴承座',
  '- B-201 电机',
].join('\n')

function renderMarkdown() {
  mockGetMetadata.mockResolvedValue({
    mediaType: 'text/markdown',
    sizeBytes: markdown.length,
    filename: '说明.md',
  })
  mockReadAccess.mockResolvedValue(new Response(markdown))
  return render(
    <TextAttachmentPreviewContent
      target={{
        kind: 'text',
        filename: '说明.md',
        typeFilename: '1.md',
        attachmentSrc: 'mention://attachment/1.md',
      }}
      onClose={vi.fn()}
    />,
  )
}

describe('文本预览正文宽度', () => {
  it('Markdown 阅读态的正文容器收到 readable 宽度（max-w-3xl）', async () => {
    renderMarkdown()
    await screen.findByText('盘点说明')

    const body = document.querySelector('.markdown-body')
    expect(body).not.toBeNull()
    const container = body?.parentElement
    expect(container).not.toBeNull()
    expect(container?.className).toContain('max-w-3xl')
    expect(container?.className).toContain('mx-auto')
  })
})
