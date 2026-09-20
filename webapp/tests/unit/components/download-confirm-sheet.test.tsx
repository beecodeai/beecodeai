import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DownloadConfirmSheet } from '@/components/attachment-preview/download-confirm-sheet'
import { useDownloadConfirmStore } from '@/components/attachment-preview/download-confirm-store'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { consumeOverlayBack } from '@/navigation/overlay-back'

vi.mock('@/components/attachment-preview/download-preview-file', () => ({
  downloadPreviewFile: vi.fn(),
}))

const mockDownloadPreviewFile = vi.mocked(downloadPreviewFile)

const target = {
  attachmentSrc: 'mention://attachment/20260815/8b402b2c-5355-48d9-ab93-d3c3820c45d1.zip',
  filename: '构建产物.zip',
  typeFilename: '20260815/8b402b2c-5355-48d9-ab93-d3c3820c45d1.zip',
}

function openSheet() {
  act(() => {
    useDownloadConfirmStore.getState().request(target)
  })
}

describe('DownloadConfirmSheet', () => {
  beforeEach(() => {
    useDownloadConfirmStore.getState().close()
    mockDownloadPreviewFile.mockReset().mockResolvedValue(undefined)
  })

  it('shows the filename and only downloads after the primary action', async () => {
    render(<DownloadConfirmSheet />)
    expect(screen.queryByText('构建产物.zip')).not.toBeInTheDocument()

    openSheet()
    expect(await screen.findByText('构建产物.zip')).toBeInTheDocument()
    expect(mockDownloadPreviewFile).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    await waitFor(() =>
      expect(mockDownloadPreviewFile).toHaveBeenCalledWith(target.attachmentSrc, target.filename),
    )
    await waitFor(() => expect(useDownloadConfirmStore.getState().target).toBeNull())
  })

  it('closes through the overlay back handler without downloading', async () => {
    render(<DownloadConfirmSheet />)
    openSheet()
    await screen.findByText('构建产物.zip')

    let consumed = false
    act(() => {
      consumed = consumeOverlayBack()
    })

    expect(consumed).toBe(true)
    await waitFor(() => expect(useDownloadConfirmStore.getState().target).toBeNull())
    expect(mockDownloadPreviewFile).not.toHaveBeenCalled()
    expect(consumeOverlayBack()).toBe(false)
  })
})
