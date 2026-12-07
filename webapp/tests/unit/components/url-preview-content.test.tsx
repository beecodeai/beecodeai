import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
import { AttachmentPreviewContent } from '@/components/attachment-preview/attachment-preview-content'
import { AttachmentPreviewToolbar } from '@/components/attachment-preview/attachment-preview-toolbar'
import { UrlPreviewContent } from '@/components/attachment-preview/url-preview-content'
import { MarkdownContent } from '@/components/markdown/markdown-content'
import { openLink } from '@/utils/open-link'

const platform = vi.hoisted(() => ({ native: true }))
const { mockCopy } = vi.hoisted(() => ({ mockCopy: vi.fn() }))

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isCapacitor: () => platform.native,
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mockCopy, copied: false }),
}))
vi.mock('@/utils/open-link', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/open-link')>()),
  openLink: vi.fn(),
}))
vi.mock('@/lib/shiki', () => ({
  SHIKI_MAX_INPUT_LENGTH: 100 * 1024,
  getHighlighter: () => Promise.resolve(null),
  highlightCode: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
  guessPreviewLang: () => 'text',
  resolveLang: (lang: string) => lang,
}))
vi.mock('@/lib/mermaid', () => ({ renderMermaid: () => Promise.resolve('') }))

const mockOpenLink = vi.mocked(openLink)
const LINK = 'https://proto.test/4473'

function renderLink(label?: string) {
  return render(<UrlPreviewContent target={{ kind: 'url', url: LINK, label }} onClose={vi.fn()} />)
}

function frame(): HTMLIFrameElement {
  const element = document.querySelector('iframe')
  if (!element) throw new Error('iframe not rendered')
  return element
}

beforeEach(() => {
  platform.native = true
  useActionSheetStore.getState().close()
  mockCopy.mockClear()
  mockOpenLink.mockClear()
})

afterEach(() => {
  useActionSheetStore.getState().close()
})

describe('任务里点链接的分流', () => {
  it('手机 App 的任务页点 http 链接直接进预览，不弹操作面板', () => {
    const onPreviewRequest = vi.fn()
    render(<MarkdownContent content={`[打开原型](${LINK})`} onPreviewRequest={onPreviewRequest} />)

    fireEvent.click(screen.getByText('打开原型'))

    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'url',
      url: LINK,
      label: '打开原型',
    })
    expect(useActionSheetStore.getState().target).toBeNull()
  })

  it('没有宿主时仍然弹操作面板', () => {
    render(<MarkdownContent content={`[打开原型](${LINK})`} />)

    fireEvent.click(screen.getByText('打开原型'))

    expect(useActionSheetStore.getState().target).toEqual({
      kind: 'link',
      href: LINK,
      label: '打开原型',
      actions: ['copy-link', 'open-in-browser'],
    })
  })

  it('桌面端与网页端（非原生环境）也直接进预览', () => {
    platform.native = false
    const onPreviewRequest = vi.fn()
    render(<MarkdownContent content={`[打开原型](${LINK})`} onPreviewRequest={onPreviewRequest} />)

    fireEvent.click(screen.getByText('打开原型'))

    expect(onPreviewRequest).toHaveBeenCalledWith({
      kind: 'url',
      url: LINK,
      label: '打开原型',
    })
    expect(useActionSheetStore.getState().target).toBeNull()
  })

  it('mailto 维持复制邮箱，不受预览分流影响', () => {
    const onPreviewRequest = vi.fn()
    render(<MarkdownContent content="[写信](mailto:a@b.com)" onPreviewRequest={onPreviewRequest} />)

    fireEvent.click(screen.getByText('写信'))

    expect(onPreviewRequest).not.toHaveBeenCalled()
    expect(useActionSheetStore.getState().target).toEqual({
      kind: 'link',
      href: 'mailto:a@b.com',
      label: '写信',
      actions: ['copy-email'],
    })
  })
})

describe('UrlPreviewContent 标题区', () => {
  it('链接文字是主标题，域名是副标题', () => {
    renderLink('打开原型')

    expect(screen.getByText('打开原型')).toBeInTheDocument()
    expect(screen.getByText('proto.test')).toBeInTheDocument()
  })

  it('没有链接文字时只显示域名一行', () => {
    renderLink()

    const title = screen.getByText('proto.test')
    expect(title.parentElement?.textContent).toBe('proto.test')
  })

  it('链接文字本身就是域名时不重复显示', () => {
    renderLink('proto.test')

    expect(screen.getAllByText('proto.test')).toHaveLength(1)
  })

  it('地址解析不出来时退回显示原始地址', async () => {
    render(<UrlPreviewContent target={{ kind: 'url', url: 'http://' }} onClose={vi.fn()} />)

    expect(screen.getByText('http://')).toBeInTheDocument()
    // jsdom 会给 iframe 派发 load，等它落到 act 内，避免告警。
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  })
})

describe('UrlPreviewContent 顶部操作', () => {
  it('刷新会重新加载预览页', () => {
    renderLink('打开原型')
    const before = frame()
    // jsdom 不会真的加载 iframe，手工给一次 load 让遮罩消失。
    fireEvent.load(before)
    expect(screen.queryByText('加载中...')).not.toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('刷新'))

    expect(frame()).not.toBe(before)
    expect(screen.getByText('加载中...')).toBeInTheDocument()
  })

  it('访问网页先关闭预览再交给系统打开', async () => {
    const onClose = vi.fn()
    render(
      <UrlPreviewContent
        target={{ kind: 'url', url: LINK, label: '打开原型' }}
        onClose={onClose}
      />,
    )

    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('访问网页'))

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(mockOpenLink).toHaveBeenCalledWith(LINK)
  })

  it('复制链接写入剪贴板', async () => {
    renderLink('打开原型')

    fireEvent.click(screen.getByLabelText('更多操作'))
    fireEvent.click(await screen.findByText('复制链接'))

    await waitFor(() => expect(mockCopy).toHaveBeenCalledWith(LINK))
  })
})

describe('预览工具栏动作位宽度', () => {
  /** 左侧关闭位与右侧动作位：两侧等宽，标题才居中。 */
  function sideSlots() {
    const toolbar = document.querySelector('div[style*="padding-top"]')
    const children = [...(toolbar?.children ?? [])]
    return [children[0]?.className ?? '', children[2]?.className ?? '']
  }

  it('默认只预留一个按钮的宽度，既有预览的标题宽度不变', () => {
    render(<AttachmentPreviewToolbar title="文件名" onClose={vi.fn()} actions={<span>⋯</span>} />)

    for (const className of sideSlots()) {
      expect(className).toContain('size-9')
      expect(className).not.toContain('min-w-[4.5rem]')
    }
  })

  it('两个动作时才放宽到两个按钮的宽度', () => {
    render(
      <AttachmentPreviewToolbar
        title="文件名"
        onClose={vi.fn()}
        actionSlots={2}
        actions={<span>⋯</span>}
      />,
    )

    for (const className of sideSlots()) expect(className).toContain('min-w-[4.5rem]')
  })
})

describe('url 预览目标的渲染边界', () => {
  it('分发到外链预览，iframe 带 sandbox 且不允许顶层跳转', () => {
    render(
      <AttachmentPreviewContent
        contentWidth="full"
        target={{ kind: 'url', url: LINK, label: '打开原型' }}
        onClose={vi.fn()}
      />,
    )

    const sandbox = frame().getAttribute('sandbox')
    expect(sandbox).toContain('allow-scripts')
    expect(sandbox).toContain('allow-same-origin')
    expect(sandbox).not.toContain('allow-top-navigation')
    expect(frame().getAttribute('src')).toBe(LINK)
  })

  it('外链预览的两个动作位用宽槽位，删掉 actionSlots 会红', () => {
    render(
      <AttachmentPreviewContent
        contentWidth="full"
        target={{ kind: 'url', url: LINK, label: '打开原型' }}
        onClose={vi.fn()}
      />,
    )

    const toolbar = document.querySelector('div[style*="padding-top"]')
    const sides = [...(toolbar?.children ?? [])].filter((_, index) => index !== 1)
    expect(sides).toHaveLength(2)
    for (const side of sides) expect(side.className).toContain('min-w-[4.5rem]')
  })
})
