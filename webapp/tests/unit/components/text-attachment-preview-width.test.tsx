import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  DOCUMENT_COLUMN_MAX_WIDTH,
  TextAttachmentPreviewContent,
} from '@/components/attachment-preview/text-attachment-preview-content'

/**
 * 桌面文本预览的正文宽度（整屏档 `document`）：
 * - 上限只落在正文列上（1080，常量只定义一次）；
 * - 滚动层通栏，滚动条贴视口 / 面板右缘——不会停在正文列右缘（那正是「滚动条悬在页面中间」）。
 * 手机宽度小于 1080，约束不生效。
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

function renderMarkdown(contentWidth: 'full' | 'document' = 'document') {
  mockGetMetadata.mockResolvedValue({
    mediaType: 'text/markdown',
    sizeBytes: markdown.length,
    filename: '说明.md',
  })
  mockReadAccess.mockResolvedValue(new Response(markdown))
  return render(
    <TextAttachmentPreviewContent
      contentWidth={contentWidth}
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
  it('document 档：正文列上限 1080，滚动层通栏不留宽度限制', async () => {
    renderMarkdown('document')
    await screen.findByText('盘点说明')

    const body = document.querySelector('.markdown-body')
    expect(body).not.toBeNull()
    const column = body?.parentElement
    expect(column).not.toBeNull()
    expect(column?.style.maxWidth).toBe(DOCUMENT_COLUMN_MAX_WIDTH + 'px')
    expect(column?.className).toContain('mx-auto')

    // 滚动层是正文列的父层：通栏，滚动条才会贴视口（或面板）右缘。
    const scroller = screen.getByTestId('text-preview-scroller')
    expect(scroller.className).toContain('overflow-auto')
    expect(scroller.className).not.toContain('max-w-3xl')
    expect(scroller.style.maxWidth).toBe('')
    expect(scroller.contains(column)).toBe(true)
  })

  it('full 档：正文列不限宽（面板内用满可用宽度）', async () => {
    renderMarkdown('full')
    await screen.findByText('盘点说明')

    const body = document.querySelector('.markdown-body')
    const column = body?.parentElement
    expect(column?.style.maxWidth).toBe('')
    expect(column?.className).not.toContain('mx-auto')
  })
})
