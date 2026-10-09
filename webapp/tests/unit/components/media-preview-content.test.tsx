import { fireEvent, render, screen } from '@testing-library/react'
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

// 播放器运行时单独懒加载；单测里替换为轻量替身，只验证渲染分支与全屏联动。
vi.mock('@/components/attachment-preview/media-preview-content', () => ({
  default: ({
    mediaUrl,
    mediaType,
    immersive,
    onImmersiveChange,
    onClose,
  }: {
    mediaUrl: string
    mediaType: string
    immersive: boolean
    onImmersiveChange: (value: boolean) => void
    onClose: () => void
  }) => (
    <div data-testid="media-player" data-url={mediaUrl} data-type={mediaType}>
      <span>{immersive ? '沉浸' : '普通'}</span>
      <button type="button" onClick={() => onImmersiveChange(true)}>
        进入全屏
      </button>
      <button type="button" onClick={onClose}>
        退出全屏
      </button>
    </div>
  ),
}))

function renderMedia() {
  return render(
    <TextAttachmentPreviewContent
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

  it('hides the preview toolbar while the player is immersive', async () => {
    renderMedia()
    await screen.findByTestId('media-player')
    expect(screen.getByLabelText('关闭预览')).toBeInTheDocument()

    fireEvent.click(screen.getByText('进入全屏'))

    expect(screen.queryByLabelText('关闭预览')).not.toBeInTheDocument()
    expect(screen.getByText('沉浸')).toBeInTheDocument()
  })

  it('exits the preview from the immersive exit button', async () => {
    const onClose = vi.fn()
    render(
      <TextAttachmentPreviewContent
        target={{
          kind: 'text',
          filename: 'clip.mp4',
          typeFilename: 'clip.mp4',
          attachmentSrc: 'mention://attachment/9.mp4',
        }}
        onClose={onClose}
      />,
    )
    await screen.findByTestId('media-player')
    fireEvent.click(screen.getByText('进入全屏'))
    fireEvent.click(screen.getByText('退出全屏'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
