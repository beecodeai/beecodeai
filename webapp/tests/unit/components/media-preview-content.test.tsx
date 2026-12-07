import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TextAttachmentPreviewContent } from '@/components/attachment-preview/text-attachment-preview-content'

const { mockGetMetadata } = vi.hoisted(() => ({ mockGetMetadata: vi.fn() }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      createAccessUrl: async () => ({ accessPath: 'https://server.test/api/file/access/abc' }),
      getMetadata: mockGetMetadata,
      readAccess: vi.fn(),
    },
    attachment: { read: vi.fn(), downloadUrl: vi.fn() },
    workfile: { read: vi.fn(), downloadUrl: vi.fn() },
    pullRequest: { resolveLinks: vi.fn().mockResolvedValue({ items: [] }) },
  }),
}))

// 播放器运行时单独懒加载；单测里替换为轻量替身，只验证渲染分支。
vi.mock('@/components/attachment-preview/media-preview-content', () => ({
  default: ({ mediaUrl, mediaType }: { mediaUrl: string; mediaType: string }) => (
    <div data-testid="media-player" data-url={mediaUrl} data-type={mediaType} />
  ),
}))

function renderMedia() {
  return render(
    <TextAttachmentPreviewContent
      contentWidth="full"
      target={{
        kind: 'text',
        filename: 'clip.mp4',
        typeFilename: 'clip.mp4',
        attachmentSrc: 'mention://attachment/9.mp4',
      }}
      onClose={vi.fn()}
    />,
  )
}

describe('Media attachment preview', () => {
  beforeEach(() => {
    mockGetMetadata
      .mockReset()
      .mockResolvedValue({ mediaType: 'video/mp4', sizeBytes: 2048, filename: 'clip.mp4' })
  })

  it('renders the lazy player with the signed URL for video attachments', async () => {
    renderMedia()
    const player = await screen.findByTestId('media-player')
    expect(player).toHaveAttribute('data-url', 'https://server.test/api/file/access/abc')
    expect(player).toHaveAttribute('data-type', 'video/mp4')
    // 视频预览始终是普通浮层：工具栏（含关闭）与评论条不随播放器状态隐藏。
    expect(screen.getByLabelText('关闭预览')).toBeInTheDocument()
  })

  it('passes audio media types to the player', async () => {
    mockGetMetadata.mockResolvedValue({
      mediaType: 'audio/mpeg',
      sizeBytes: 4096,
      filename: 'voice.mp3',
    })
    renderMedia()
    expect(await screen.findByTestId('media-player')).toHaveAttribute('data-type', 'audio/mpeg')
  })
})
