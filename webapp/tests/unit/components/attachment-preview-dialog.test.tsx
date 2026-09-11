import { act, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentPreviewDialog } from '@/components/attachment-preview/attachment-preview-dialog'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { usePreviewHistory } from '@/components/attachment-preview/use-preview-history'
import { openAttachment } from '@/utils/open-link'

const readAttachment = vi.fn()
const textAttachmentRef = 'mention://attachment/20260815/0198a123-4567-7890-abcd-ef0123456789.txt'
const markdownAttachmentRef =
  'mention://attachment/20260815/0c3947c7-51c8-43a7-a943-a22df6e3235b.md'
const downloadUrl = vi.fn(
  () => 'https://server.test/api/attachment/20260815/0198a123-4567-7890-abcd-ef0123456789.txt',
)
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      readAccess: readAttachment,
      createAccessUrl: async (ref: string) => ({ accessPath: downloadUrl(ref) }),
    },
  }),
}))

vi.mock('@/utils/platform', () => ({ isCapacitor: () => true }))
vi.mock('@/utils/open-link', () => ({
  openAttachment: vi.fn(),
  openLinkInBrowser: vi.fn(),
}))

function DialogHarness({ onClosed }: { onClosed: () => void }) {
  const [target, setTarget] = useState<AttachmentPreviewTarget | null>({
    kind: 'image',
    url: 'http://example.com/image.png',
    alt: 'Image preview',
  })
  return (
    <AttachmentPreviewDialog
      target={target}
      onClose={() => {
        setTarget(null)
        onClosed()
      }}
    />
  )
}

function HistoryDepthHarness() {
  const [depth, setDepth] = useState(2)
  const close = usePreviewHistory(depth, () => setDepth((current) => Math.max(0, current - 1)))
  return (
    <div>
      <span>深度 {depth}</span>
      <button type="button" onClick={close}>
        关闭一层
      </button>
      <button type="button" onClick={() => setDepth(1)}>
        重新打开
      </button>
      <button type="button" onClick={() => setDepth(0)}>
        外部清空
      </button>
    </div>
  )
}

describe('AttachmentPreviewDialog history', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.mocked(openAttachment).mockClear()
    readAttachment.mockReset()
    vi.spyOn(window.history, 'pushState').mockImplementation(() => undefined)
    vi.spyOn(window.history, 'back').mockImplementation(() => undefined)
    vi.spyOn(window.history, 'go').mockImplementation(() => undefined)
  })

  it('does not consume the preview history entry during StrictMode effect replay', async () => {
    const onClosed = vi.fn()
    render(
      <StrictMode>
        <DialogHarness onClosed={onClosed} />
      </StrictMode>,
    )

    await Promise.resolve()

    expect(onClosed).not.toHaveBeenCalled()
    expect(window.history.back).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog', { name: 'Image preview' })).toBeInTheDocument()
  })

  it('removes the preview history entry when the host really unmounts', async () => {
    const { unmount } = render(<DialogHarness onClosed={vi.fn()} />)

    unmount()
    await Promise.resolve()

    expect(window.history.back).toHaveBeenCalledOnce()
  })

  it('keeps the full-screen image toolbar below the top safe area', () => {
    render(<DialogHarness onClosed={vi.fn()} />)

    expect(screen.getByRole('button', { name: '关闭预览' }).parentElement).toHaveStyle({
      paddingTop: 'calc(8px + var(--preview-safe-top, 0px))',
    })
  })

  it('labels a nested preview action as returning to its parent', () => {
    render(
      <AttachmentPreviewDialog
        target={{ kind: 'image', url: 'http://example.com/image.png', alt: 'Nested image' }}
        onClose={vi.fn()}
        nested
      />,
    )

    expect(screen.getByRole('button', { name: '返回上一层' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '关闭预览' })).not.toBeInTheDocument()
  })

  it('pushes one history entry and button close removes that entry once', () => {
    const onClosed = vi.fn()
    render(<DialogHarness onClosed={onClosed} />)

    expect(window.history.pushState).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }))

    expect(onClosed).toHaveBeenCalledOnce()
    expect(window.history.back).toHaveBeenCalledOnce()
  })

  it('keeps the Dialog open and renders SDK read errors without URL fallback', async () => {
    readAttachment.mockRejectedValue(new Error('Attachment unavailable'))
    const onClosed = vi.fn()
    const target: AttachmentPreviewTarget = {
      kind: 'text',
      attachmentSrc: textAttachmentRef,
      filename: 'note.txt',
      typeFilename: 'note.txt',
    }

    const windowOpen = vi.spyOn(window, 'open')
    render(<AttachmentPreviewDialog target={target} onClose={onClosed} />)

    expect(await screen.findByText('附件读取失败')).toBeInTheDocument()
    expect(screen.getByText('Attachment unavailable')).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'note.txt' })).toBeInTheDocument()
    expect(onClosed).not.toHaveBeenCalled()
    expect(openAttachment).not.toHaveBeenCalled()
    expect(windowOpen).not.toHaveBeenCalled()
  })

  it('renders an oversized text attachment as an error with the shared action menu', async () => {
    readAttachment.mockResolvedValue({
      headers: new Headers({
        'Content-Length': String(2 * 1024 * 1024 + 1),
        'content-type': 'text/plain',
      }),
    })
    const onClosed = vi.fn()
    const target: AttachmentPreviewTarget = {
      kind: 'text',
      attachmentSrc: markdownAttachmentRef,
      filename: 'large.md',
      typeFilename: 'large.md',
    }

    render(<AttachmentPreviewDialog target={target} onClose={onClosed} />)

    expect(await screen.findByText('附件读取失败')).toBeInTheDocument()
    expect(screen.getByText('文件超过 2 MiB 文本预览上限')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }))
    expect(screen.getByText('用浏览器打开')).toBeInTheDocument()
    expect(screen.getByText('下载文件')).toBeInTheDocument()
    expect(screen.queryByText('复制全文')).not.toBeInTheDocument()
    expect(onClosed).not.toHaveBeenCalled()
    expect(openAttachment).not.toHaveBeenCalled()
  })

  it('consumes a popstate by closing without navigating back again', () => {
    const onClosed = vi.fn()
    render(<DialogHarness onClosed={onClosed} />)

    act(() => window.dispatchEvent(new PopStateEvent('popstate')))

    expect(onClosed).toHaveBeenCalledOnce()
    expect(window.history.back).not.toHaveBeenCalled()
  })

  it('maps each Android back action to exactly one preview layer across reopen', () => {
    render(<HistoryDepthHarness />)

    expect(window.history.pushState).toHaveBeenCalledTimes(2)
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    expect(screen.getByText('深度 1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '关闭一层' }))
    expect(screen.getByText('深度 0')).toBeInTheDocument()
    expect(window.history.back).toHaveBeenCalledOnce()

    fireEvent.click(screen.getByRole('button', { name: '重新打开' }))
    act(() => window.dispatchEvent(new PopStateEvent('popstate')))
    expect(screen.getByText('深度 0')).toBeInTheDocument()
  })

  it('removes every Android history entry when the preview stack is cleared externally', () => {
    render(<HistoryDepthHarness />)

    expect(window.history.pushState).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: '外部清空' }))

    expect(screen.getByText('深度 0')).toBeInTheDocument()
    expect(window.history.go).toHaveBeenCalledWith(-2)
  })

  it('leaves Escape to a dialog displayed above the attachment preview', () => {
    const { rerender } = render(
      <>
        <HistoryDepthHarness />
        <div role="dialog">PR 详情</div>
      </>,
    )

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByText('深度 2')).toBeInTheDocument()

    rerender(<HistoryDepthHarness />)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.getByText('深度 1')).toBeInTheDocument()
  })
})
