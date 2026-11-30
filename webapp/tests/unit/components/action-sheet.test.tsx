import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ActionSheet } from '@/components/attachment-preview/action-sheet'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
import { downloadPreviewFile } from '@/components/attachment-preview/download-preview-file'
import { consumeOverlayBack } from '@/navigation/overlay-back'
import { enqueueDownload } from '@/plugins/file-download'
import { openLink } from '@/utils/open-link'

vi.mock('@/components/attachment-preview/download-preview-file', () => ({
  downloadPreviewFile: vi.fn(),
}))

vi.mock('@/plugins/file-download', () => ({
  enqueueDownload: vi.fn(),
  extractFilename: (url: string) => url.split('/').pop() ?? url,
}))

vi.mock('@/utils/open-link', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/open-link')>()),
  openLink: vi.fn(),
  openAttachment: vi.fn(),
}))

const { mockCopy } = vi.hoisted(() => ({ mockCopy: vi.fn() }))

vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mockCopy, copied: false }),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      createAccessUrl: async (ref: string) => ({
        accessPath: `https://server.test/api/attachment/${ref.slice('mention://attachment/'.length)}`,
      }),
    },
  }),
}))

const mockDownloadPreviewFile = vi.mocked(downloadPreviewFile)
const mockEnqueueDownload = vi.mocked(enqueueDownload)
const mockOpenLink = vi.mocked(openLink)

const fileTarget = {
  kind: 'file' as const,
  attachmentSrc: 'mention://attachment/1.zip',
  filename: '构建产物.zip',
  typeFilename: '1.zip',
}

/** 桌面 / 手机外壳由 useIsDesktop 决定；jsdom 没有 matchMedia 时按手机处理。 */
function mockViewport(desktop: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: desktop && query === '(min-width: 768px)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
}

describe('ActionSheet', () => {
  beforeEach(() => {
    useActionSheetStore.getState().close()
    mockDownloadPreviewFile.mockReset().mockResolvedValue(undefined)
    mockEnqueueDownload.mockReset().mockResolvedValue({ downloadId: 1, status: 'enqueued' })
    mockCopy.mockClear()
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    mockViewport(false)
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

  it('下载链接给出下载与复制链接，点下载走 enqueueDownload', async () => {
    render(<ActionSheet />)
    const href = 'https://server.test/dl/build/beecodeai-setup-windows-x64.exe'
    act(() => {
      useActionSheetStore.getState().request({
        kind: 'link',
        href,
        label: '艺爪编程安装程序',
        filename: '艺爪编程安装程序-build.exe',
        actions: ['download', 'copy-link'],
      })
    })
    expect(await screen.findByText('艺爪编程安装程序')).toBeInTheDocument()
    expect(screen.getByText(href)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /下载/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /复制链接/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /下载/ }))
    await waitFor(() =>
      expect(mockEnqueueDownload).toHaveBeenCalledWith({
        url: href,
        filename: '艺爪编程安装程序-build.exe',
      }),
    )
    await waitFor(() => expect(useActionSheetStore.getState().target).toBeNull())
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

  it('文件操作 Sheet 显示复制引用，点击写 canonical ref', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore
        .getState()
        .request({ ...fileTarget, actions: ['download', 'copy-link', 'copy-reference'] })
    })
    await screen.findByText('构建产物.zip')
    expect(screen.getByText('文件操作')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /复制引用/ }))
    expect(mockCopy).toHaveBeenCalledWith('[构建产物.zip](mention://attachment/1.zip)')
  })

  it('文件操作 Sheet 的复制链接走签名 URL', async () => {
    render(<ActionSheet />)
    act(() => {
      useActionSheetStore
        .getState()
        .request({ ...fileTarget, actions: ['download', 'copy-link', 'copy-reference'] })
    })
    await screen.findByText('构建产物.zip')

    fireEvent.click(screen.getByRole('button', { name: /复制链接/ }))
    await waitFor(() =>
      expect(mockCopy).toHaveBeenCalledWith(
        'https://server.test/api/attachment/1.zip?name=%E6%9E%84%E5%BB%BA%E4%BA%A7%E7%89%A9.zip',
      ),
    )
  })

  it('桌面贴锚链接浮层：标题居中、按钮全宽（与手机端一致）', async () => {
    mockViewport(true)
    render(<ActionSheet />)
    const anchor = document.createElement('button')
    document.body.appendChild(anchor)

    act(() => {
      useActionSheetStore.getState().request(
        {
          kind: 'link',
          href: 'https://docs.example.com/guide',
          label: '示例站点',
          actions: ['copy-link', 'open-in-browser'],
        },
        anchor,
      )
    })

    expect(await screen.findByText('示例站点')).toHaveClass('text-center')
    const primary = screen.getByRole('button', { name: /访问网页/ })
    const secondary = screen.getByRole('button', { name: /复制链接/ })
    expect(primary).toHaveClass('w-full')
    expect(primary).not.toHaveClass('text-left')
    expect(secondary).toHaveClass('w-full')
    expect(screen.getByText('https://docs.example.com/guide')).toHaveClass('mx-4')
    // 高度由共享 PopoverContent 兜底：512 上限、再受 70vh 与可用高度约束。
    expect(screen.getByRole('dialog')).toHaveClass(
      'max-h-[min(32rem,70vh,var(--radix-popover-content-available-height))]',
    )
    anchor.remove()
  })

  it('桌面贴锚文件浮层 4 个动作时仍完整可见（高度上限覆盖）', async () => {
    mockViewport(true)
    render(<ActionSheet />)
    const anchor = document.createElement('button')
    document.body.appendChild(anchor)

    act(() => {
      useActionSheetStore.getState().request(
        {
          ...fileTarget,
          actions: ['preview', 'download', 'copy-link', 'copy-reference'],
        },
        anchor,
      )
    })

    expect(await screen.findByText('文件操作')).toHaveClass('text-center')
    expect(screen.getByRole('button', { name: /预览/ })).toHaveClass('w-full')
    expect(screen.getByRole('button', { name: /下载/ })).toHaveClass('w-full')
    expect(screen.getByRole('button', { name: /复制链接/ })).toHaveClass('w-full')
    expect(screen.getByRole('button', { name: /复制引用/ })).toHaveClass('w-full')
    // 高度由共享 PopoverContent 兜底：512 上限、再受 70vh 与可用高度约束。
    expect(screen.getByRole('dialog')).toHaveClass(
      'max-h-[min(32rem,70vh,var(--radix-popover-content-available-height))]',
    )
    anchor.remove()
  })

  it('桌面贴锚文件浮层：标题居中、按钮全宽（与手机端一致）', async () => {
    mockViewport(true)
    render(<ActionSheet />)
    const anchor = document.createElement('button')
    document.body.appendChild(anchor)

    act(() => {
      useActionSheetStore
        .getState()
        .request({ ...fileTarget, actions: ['download', 'copy-link', 'copy-reference'] }, anchor)
    })

    expect(await screen.findByText('文件操作')).toHaveClass('text-center')
    expect(screen.getByRole('button', { name: /下载/ })).toHaveClass('w-full')
    expect(screen.getByRole('button', { name: /复制链接/ })).toHaveClass('w-full')
    expect(screen.getByRole('button', { name: /复制引用/ })).toHaveClass('w-full')
    anchor.remove()
  })

  it('程序化 content 对话框保持左标题 + 紧凑行（本次范围外）', async () => {
    mockViewport(true)
    render(<ActionSheet />)

    act(() => {
      useActionSheetStore.getState().request({
        kind: 'link',
        href: 'https://docs.example.com/guide',
        label: '示例站点',
        actions: ['copy-link', 'open-in-browser'],
      })
    })

    expect(await screen.findByText('示例站点')).not.toHaveClass('text-center')
    expect(screen.getByRole('button', { name: /访问网页/ })).toHaveClass('text-left')
    expect(screen.getByText('https://docs.example.com/guide')).toHaveClass('mx-1')
  })
})
