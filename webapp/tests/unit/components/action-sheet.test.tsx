import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ActionSheet } from '@/components/attachment-preview/action-sheet'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { consumeOverlayBack } from '@/navigation/overlay-back'
import { openLink } from '@/utils/open-link'

vi.mock('@/components/attachment-preview/download-preview-file', () => ({
  downloadPreviewFile: vi.fn(),
}))

vi.mock('@/utils/open-link', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/open-link')>()),
  openLink: vi.fn(),
  openAttachment: vi.fn(),
}))

const mockDownloadPreviewFile = vi.mocked(downloadPreviewFile)
const mockOpenLink = vi.mocked(openLink)

const fileTarget = {
  kind: 'file' as const,
  attachmentSrc: 'mention://attachment/20260815/8b402b2c-5355-48d9-ab93-d3c3820c45d1.zip',
  filename: '构建产物.zip',
  typeFilename: '20260815/8b402b2c-5355-48d9-ab93-d3c3820c45d1.zip',
}

describe('ActionSheet', () => {
  beforeEach(() => {
    useActionSheetStore.getState().close()
    mockDownloadPreviewFile.mockReset().mockResolvedValue(undefined)
  })

  it('下载类文件只给下载，点击后调用 downloadPreviewFile 并关闭', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore.getState().request({ ...fileTarget, actions: ['download'] })
    })
    expect(await screen.findByText('构建产物.zip')).toBeInTheDocument()
    expect(screen.queryByText('预览')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /下载/ }))
    await waitFor(() =>
      expect(mockDownloadPreviewFile).toHaveBeenCalledWith(
        fileTarget.attachmentSrc,
        fileTarget.filename,
      ),
    )
    await waitFor(() => expect(useActionSheetStore.getState().target).toBeNull())
  })

  it('选择类文件显示「文件操作」与预览 / 下载两个动作', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore
        .getState()
        .request({ ...fileTarget, filename: '宣传册.pdf', actions: ['preview', 'download'] })
    })
    expect(await screen.findByText('文件操作')).toBeInTheDocument()
    expect(screen.getByText('宣传册.pdf')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /预览/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /下载/ })).toBeInTheDocument()
  })

  it('普通外链显示复制链接与访问网页，且主按钮在前', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore.getState().request({
        kind: 'link',
        href: 'https://docs.example.com/guide',
        actions: ['copy-link', 'open-in-browser'],
      })
    })
    expect(await screen.findByText('https://docs.example.com/guide')).toBeInTheDocument()
    const primary = screen.getByRole('button', { name: /访问网页/ })
    const secondary = screen.getByRole('button', { name: /复制链接/ })
    expect(primary).toBeInTheDocument()
    expect(secondary).toBeInTheDocument()
    // 主按钮在 DOM 中先于次要按钮
    expect(
      primary.compareDocumentPosition(secondary) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('点「访问网页」调用 openLink（APP 内 WebView）', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore.getState().request({
        kind: 'link',
        href: 'https://docs.example.com/guide',
        actions: ['copy-link', 'open-in-browser'],
      })
    })
    await screen.findByText('https://docs.example.com/guide')

    fireEvent.click(screen.getByRole('button', { name: /访问网页/ }))
    await waitFor(() => expect(mockOpenLink).toHaveBeenCalledWith('https://docs.example.com/guide'))
  })

  it('mailto 只给复制邮箱，tel 只给复制号码', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore.getState().request({
        kind: 'link',
        href: 'mailto:foo@bar.com?subject=x',
        actions: ['copy-email'],
      })
    })
    expect(await screen.findByText('复制邮箱')).toBeInTheDocument()
    expect(screen.queryByText('复制链接')).not.toBeInTheDocument()
    expect(screen.queryByText('访问网页')).not.toBeInTheDocument()

    act(() => useActionSheetStore.getState().close())
    act(() => {
      useActionSheetStore
        .getState()
        .request({ kind: 'link', href: 'tel:10086', actions: ['copy-phone'] })
    })
    expect(await screen.findByText('复制号码')).toBeInTheDocument()
    expect(screen.queryByText('复制链接')).not.toBeInTheDocument()
  })

  it('链接 Sheet 标题优先显示锚文本，缺失时回退「链接」', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore.getState().request({
        kind: 'link',
        href: 'https://docs.example.com/guide',
        label: '示例站点',
        actions: ['copy-link', 'open-in-browser'],
      })
    })
    expect(await screen.findByText('示例站点')).toBeInTheDocument()

    act(() => useActionSheetStore.getState().close())
    act(() => {
      useActionSheetStore.getState().request({
        kind: 'link',
        href: 'https://docs.example.com/guide',
        actions: ['copy-link', 'open-in-browser'],
      })
    })
    expect(await screen.findByText('链接')).toBeInTheDocument()
  })

  it('只读链接只显示完整链接 + 小复制按钮', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore.getState().request({
        kind: 'link',
        href: 'mention://workfile/12/345.png',
        actions: ['copy-link'],
      })
    })
    expect(await screen.findByText('mention://workfile/12/345.png')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制链接' })).toBeInTheDocument()
    expect(screen.queryByText('访问网页')).not.toBeInTheDocument()
  })

  it('overlay back 关闭面板且不触发下载', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore.getState().request({ ...fileTarget, actions: ['download'] })
    })
    await screen.findByText('构建产物.zip')

    let consumed = false
    act(() => {
      consumed = consumeOverlayBack()
    })
    expect(consumed).toBe(true)
    await waitFor(() => expect(useActionSheetStore.getState().target).toBeNull())
    expect(mockDownloadPreviewFile).not.toHaveBeenCalled()
    expect(consumeOverlayBack()).toBe(false)
  })
})
