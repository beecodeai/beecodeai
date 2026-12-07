import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TextAttachmentPreviewContent } from '@/components/attachment-preview/text-attachment-preview-content'

const { mockCodeToHtml, mockGetHighlighter } = vi.hoisted(() => ({
  mockCodeToHtml: vi.fn(() => '<pre class="shiki"><code>highlighted</code></pre>'),
  mockGetHighlighter: vi.fn(),
}))
vi.mock('@/lib/shiki', () => ({
  SHIKI_MAX_INPUT_LENGTH: 100,
  getHighlighter: () => {
    mockGetHighlighter()
    return Promise.resolve({
      getLoadedLanguages: () => ['json', 'text'],
      codeToHtml: mockCodeToHtml,
    })
  },
  highlightCode: (code: string) => {
    if (code.length > 100) return Promise.resolve(null)
    mockGetHighlighter()
    return Promise.resolve(mockCodeToHtml(code))
  },
  guessLangFromPath: () => 'json',
  guessPreviewLang: () => 'json',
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

function renderJson(content: string) {
  mockGetMetadata.mockResolvedValue({
    mediaType: 'application/json',
    sizeBytes: content.length,
    filename: 'data.json',
  })
  mockReadAccess.mockResolvedValue(new Response(content))
  return render(
    <TextAttachmentPreviewContent
      contentWidth="full"
      target={{
        kind: 'text',
        filename: 'data.json',
        typeFilename: 'data.json',
        attachmentSrc: 'mention://attachment/1.json',
      }}
      onClose={vi.fn()}
    />,
  )
}

describe('TextAttachmentPreviewContent JSON 阅读态', () => {
  beforeEach(() => {
    mockCodeToHtml.mockClear()
    mockGetHighlighter.mockClear()
    mockGetMetadata.mockReset()
    mockReadAccess.mockReset()
  })

  it('格式化后喂给高亮，大整数原样保留', async () => {
    renderJson('{"id":12345678901234567890,"name":"张三"}')
    await waitFor(() => expect(mockCodeToHtml).toHaveBeenCalled())
    const code = mockCodeToHtml.mock.calls[0][0] as string
    expect(code).toContain('12345678901234567890')
    expect(code).toContain('\n')
  })

  it('超过 SHIKI_MAX_INPUT_LENGTH 的内容不做高亮，直接纯文本', async () => {
    renderJson('{"a":"' + 'x'.repeat(200) + '"}')
    await waitFor(() => expect(document.body.textContent).toContain('xxxxx'))
    expect(mockCodeToHtml).not.toHaveBeenCalled()
    expect(mockGetHighlighter).not.toHaveBeenCalled()
  })

  it('超大 JSON 只渲染前 512KB 并提示下载', async () => {
    const items = Array.from({ length: 15000 }, (_, i) => '{"id":' + i + ',"name":"项目' + i + '"}')
    renderJson('{"items":[' + items.join(',') + ']}')
    await waitFor(() =>
      expect(screen.getByText(/内容较大，仅预览前 512\.0 KiB/)).toBeInTheDocument(),
    )
    const pre = [...document.querySelectorAll('pre')].find((p) => p.textContent?.includes('items'))
    expect((pre?.textContent ?? '').length).toBeLessThanOrEqual(512 * 1024)
  })
})
