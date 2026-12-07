import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Drawer, DrawerContent, DrawerTitle } from '@/components/ui/drawer'
import { FORM_DIALOG_MAX_WIDTH, FullscreenSheet } from '@/components/ui/fullscreen-sheet'
import { consumeOverlayBack } from '@/navigation/overlay-back'

const originalMatchMedia = window.matchMedia

/** 让 useIsDesktop 在 jsdom 里按给定视口宽度判定（断点与断言都落在 JS 分支上）。 */
function mockViewportWidth(width: number) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (query: string) => {
      const min = /\(min-width:\s*(\d+)px\)/.exec(query)
      return {
        matches: min ? width >= Number(min[1]) : false,
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }
    },
  })
}

function overlay() {
  return screen.getByTestId('sheet-overlay')
}

/**
 * FullscreenSheet 的合同：
 * - 默认页头（X + 标题）/ 自定义 header / 无可见 header；
 * - X / 返回键都走 onClose，closeDisabled 时都不关；
 * - 焦点进内容容器；
 * - form 档：桌面居中对话框（遮罩 + 卡片宽度常量）、手机整页；viewer 档两端整页；
 * - 底部动作区的安全区。
 */
afterEach(() => {
  cleanup()
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: originalMatchMedia,
  })
  while (consumeOverlayBack()) {
    // 覆盖层注册表是模块级单例，用例之间必须清空。
  }
})

function renderSheet(props: Partial<React.ComponentProps<typeof FullscreenSheet>> = {}) {
  const onClose = vi.fn()
  const result = render(
    <FullscreenSheet open onClose={onClose} title="整页标题" variant="form" {...props}>
      内容
    </FullscreenSheet>,
  )
  return { onClose, ...result }
}

function dialog() {
  return screen.getByRole('dialog')
}

describe('FullscreenSheet 关闭出口', () => {
  it('默认页头渲染标题和关闭按钮，点 X 关闭', () => {
    const { onClose } = renderSheet()
    expect(screen.getByRole('heading', { name: '整页标题' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closeDisabled 时 X 禁用、返回键不关闭', () => {
    const { onClose } = renderSheet({ closeDisabled: true })
    expect(screen.getByRole('button', { name: '关闭' })).toBeDisabled()
    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('Esc 关闭；closeDisabled 时 Esc 不关闭', () => {
    const onClose = vi.fn()
    const { unmount } = render(
      <FullscreenSheet open onClose={onClose} title="整页标题">
        内容
      </FullscreenSheet>,
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    unmount()

    const disabledClose = vi.fn()
    render(
      <FullscreenSheet open closeDisabled onClose={disabledClose} title="整页标题">
        内容
      </FullscreenSheet>,
    )
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(disabledClose).not.toHaveBeenCalled()
  })

  it('返回键走 onClose；关闭后注销', () => {
    const { onClose, rerender } = renderSheet()
    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).toHaveBeenCalledTimes(1)

    rerender(
      <FullscreenSheet open={false} onClose={onClose} title="整页标题">
        内容
      </FullscreenSheet>,
    )
    expect(consumeOverlayBack()).toBe(false)
  })
})

describe('FullscreenSheet 头部与可访问名称', () => {
  it('自定义 header 时标题只留给屏幕阅读器', () => {
    renderSheet({ header: <div data-testid="custom-header">工具栏</div> })
    expect(screen.getByTestId('custom-header')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '整页标题', hidden: true })).toHaveClass('sr-only')
    expect(dialog()).toHaveAccessibleName('整页标题')
  })

  it('header=null 时不渲染可见页头，但仍有可访问名称', () => {
    renderSheet({ header: null })
    expect(screen.queryByTestId('custom-header')).not.toBeInTheDocument()
    expect(dialog()).toHaveAccessibleName('整页标题')
  })
})

describe('FullscreenSheet 焦点与布局', () => {
  it('打开时焦点进内容容器，不落在关闭按钮', () => {
    renderSheet()
    expect(document.activeElement).toBe(dialog())
  })

  it('关闭后焦点回到触发元素', async () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            打开
          </button>
          <FullscreenSheet open={open} onClose={() => setOpen(false)} title="整页标题">
            内容
          </FullscreenSheet>
        </>
      )
    }
    render(<Harness />)
    const trigger = screen.getByRole('button', { name: '打开' })
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('form 档：桌面是居中对话框（遮罩 + 宽度常量 + 标题左）', () => {
    mockViewportWidth(1280)
    renderSheet()
    expect(dialog()).toHaveAttribute('data-shell', 'dialog')
    expect(dialog()).toHaveStyle({ maxWidth: FORM_DIALOG_MAX_WIDTH + 'px' })
    expect(overlay().className).toContain('bg-black/25')
    expect(screen.getByRole('heading', { name: '整页标题' })).toHaveClass('text-left')
  })

  it('form 档：手机仍是整页（无遮罩、占满视口）', () => {
    mockViewportWidth(390)
    renderSheet()
    expect(dialog()).toHaveAttribute('data-shell', 'page')
    expect(overlay().className).toContain('bg-background')
    expect(dialog().className).toContain('inset-0')
  })

  it('viewer 档：桌面也保持整页', () => {
    mockViewportWidth(1280)
    renderSheet({ variant: 'viewer' })
    expect(dialog()).toHaveAttribute('data-shell', 'page')
    expect(overlay().className).toContain('bg-background')
  })

  it('两种档点遮罩都不关闭', () => {
    mockViewportWidth(390)
    const first = renderSheet()
    fireEvent.pointerDown(overlay())
    expect(first.onClose).not.toHaveBeenCalled()
    first.unmount()

    mockViewportWidth(1280)
    const second = renderSheet()
    fireEvent.pointerDown(overlay())
    expect(second.onClose).not.toHaveBeenCalled()
  })

  it('footer 底部留 16px + 安全区', () => {
    renderSheet({ footer: <button type="button">完成</button> })
    const footer = document.querySelector('footer')
    expect(footer).toHaveStyle({ paddingBottom: 'calc(16px + var(--safe-area-bottom))' })
  })
})

/**
 * 层叠：整屏层（预览）叠在底部抽屉（创建任务）之上时，Radix 的 modal 层机制
 * 已经挡住下层的外点判定，所以不需要把整屏层登记进 layer-stack。
 * 这条用例锁住该契约：上层不关下层；关掉上层后下层仍能被遮罩关闭。
 */
describe('整屏层叠在底部抽屉之上', () => {
  function DrawerOnly({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
    return (
      <Drawer open onOpenChange={onOpenChange}>
        <DrawerContent aria-describedby={undefined}>
          <DrawerTitle>创建任务</DrawerTitle>
        </DrawerContent>
      </Drawer>
    )
  }

  it('点上层内容 / 上层遮罩都不关下层抽屉；Esc 只关上层；关掉上层后遮罩仍能关抽屉', async () => {
    const onOpenChange = vi.fn()
    function Host() {
      const [open, setOpen] = useState(true)
      return (
        <>
          <DrawerOnly onOpenChange={onOpenChange} />
          <FullscreenSheet open={open} onClose={() => setOpen(false)} title="预览" header={null}>
            <div data-testid="preview-body">预览内容</div>
          </FullscreenSheet>
        </>
      )
    }
    render(<Host />)
    await screen.findByTestId('preview-body')

    fireEvent.pointerDown(screen.getByTestId('preview-body'), { button: 0 })
    fireEvent.click(screen.getByTestId('preview-body'))
    await waitFor(() => expect(onOpenChange).not.toHaveBeenCalled())

    const overlay = Array.from(document.querySelectorAll('div')).find((element) =>
      element.className.includes('fixed inset-0 z-50 bg-background'),
    )
    expect(overlay).toBeTruthy()
    if (overlay) {
      fireEvent.pointerDown(overlay, { button: 0 })
      fireEvent.click(overlay)
    }
    await waitFor(() => expect(onOpenChange).not.toHaveBeenCalled())

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('preview-body')).toBeNull())
    expect(onOpenChange).not.toHaveBeenCalled()

    fireEvent.pointerDown(document.body, { button: 0 })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalled())
  })
})
