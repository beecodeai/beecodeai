import { act, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AttachmentPreviewDialog } from '@/components/attachment-preview/attachment-preview-dialog'
import type { AttachmentPreviewTarget } from '@/components/attachment-preview/types'
import { openAttachment } from '@/utils/open-link'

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

describe('AttachmentPreviewDialog history', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.mocked(openAttachment).mockClear()
    vi.spyOn(window.history, 'pushState').mockImplementation(() => undefined)
    vi.spyOn(window.history, 'back').mockImplementation(() => undefined)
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

  it('pushes one history entry and button close removes that entry once', () => {
    const onClosed = vi.fn()
    render(<DialogHarness onClosed={onClosed} />)

    expect(window.history.pushState).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '关闭预览' }))

    expect(onClosed).toHaveBeenCalledOnce()
    expect(window.history.back).toHaveBeenCalledOnce()
  })

  it('removes its history entry before falling back to WebView', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      headers: new Headers(),
    })
    const onClosed = vi.fn()
    const target: AttachmentPreviewTarget = {
      kind: 'text',
      attachmentSrc: 'attachment://20260809/note.txt',
      url: 'http://example.com/note.txt',
      filename: 'note.txt',
      typeFilename: 'note.txt',
    }
    const { rerender } = render(<AttachmentPreviewDialog target={target} onClose={onClosed} />)

    await vi.waitFor(() => expect(openAttachment).toHaveBeenCalledWith(target.url))
    rerender(<AttachmentPreviewDialog target={null} onClose={onClosed} />)

    expect(window.history.back).toHaveBeenCalledOnce()
    expect(vi.mocked(window.history.back).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(openAttachment).mock.invocationCallOrder[0],
    )
  })

  it('keeps an oversized text attachment in the full-screen host without fallback', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Length': String(2 * 1024 * 1024 + 1) }),
    })
    const onClosed = vi.fn()
    const target: AttachmentPreviewTarget = {
      kind: 'text',
      attachmentSrc: 'attachment://20260809/large.md',
      url: 'http://example.com/large.md',
      filename: 'large.md',
      typeFilename: 'large.md',
    }

    render(<AttachmentPreviewDialog target={target} onClose={onClosed} />)

    expect(await screen.findByText('文件过大，无法在应用内预览')).toBeInTheDocument()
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
})
