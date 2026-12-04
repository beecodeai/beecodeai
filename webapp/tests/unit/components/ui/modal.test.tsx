import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Button } from '@/components/ui/button'
import { Modal } from '@/components/ui/modal'
import { consumeOverlayBack } from '@/navigation/overlay-back'

/**
 * Modal 外壳的契约：
 * - 三种变体的关闭出口（content 有 X，confirm / edit 没有）；
 * - 关闭路径矩阵（点遮罩 / Esc / 返回键 / 拖拽，普通 / busy / maskClosable=false）；
 * - 标题对齐与底部排布；
 * - 初始焦点不落在危险按钮上。
 *
 * 不测 Radix / vaul 自身的焦点陷阱与滚动锁（它们有自己的测试）。
 * Radix 的 outside 监听在挂载后 setTimeout(0) 才注册；触发前必须等一个 tick，
 * 否则断言会在监听还不存在时通过，测不到任何拦截逻辑。
 * 手机「点遮罩关闭」在 jsdom 里拿不到 vaul 的 outside 判定（依赖真实 pointer 序列），
 * 由手工验收覆盖。
 */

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

// Radix 在没有 DialogDescription 时会警告「Missing Description」；Modal 的 description 是
// 可选插槽，不传就是没有，属于已知噪声，只屏蔽这一条（其余 warning 照常输出）。
const originalWarn = console.warn
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
    if (String(args[0]).includes('Missing `Description`')) return
    originalWarn(...args)
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  while (consumeOverlayBack()) {
    // 清空覆盖层注册表，避免用例之间互相消费
  }
})

/** Radix 的 outside 监听在挂载后 setTimeout(0) 才注册；先等它挂上再触发事件。 */
const waitForOutsideListener = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })

function renderModal(props: Partial<React.ComponentProps<typeof Modal>> = {}) {
  const onOpenChange = vi.fn()
  const result = render(
    <Modal open onOpenChange={onOpenChange} title="标题" {...props}>
      内容
    </Modal>,
  )
  return { onOpenChange, ...result }
}

describe('Modal 变体的关闭出口', () => {
  it('content 渲染右上角 X', () => {
    mockViewport(true)
    renderModal({ variant: 'content' })
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
  })

  it('confirm 不渲染 X', () => {
    mockViewport(true)
    renderModal({ variant: 'confirm' })
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull()
  })

  it('edit 不渲染 X', () => {
    mockViewport(true)
    renderModal({ variant: 'edit' })
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull()
  })

  it('busy 时 X 禁用', () => {
    mockViewport(true)
    renderModal({ variant: 'content', busy: true })
    expect(screen.getByRole('button', { name: '关闭' })).toBeDisabled()
  })
})

describe('Modal 标题与底部排布', () => {
  it('confirm 标题居中、footer 竖排全宽', () => {
    mockViewport(true)
    renderModal({ variant: 'confirm', footer: <Button>好的</Button> })
    expect(screen.getByText('标题')).toHaveClass('text-center')
    const footer = document.querySelector('footer')
    expect(footer).toHaveClass('flex-col')
  })

  it('content 标题左对齐、footer 横排', () => {
    mockViewport(true)
    renderModal({ variant: 'content', footer: <Button>应用</Button> })
    expect(screen.getByText('标题')).not.toHaveClass('text-center')
    const footer = document.querySelector('footer')
    expect(footer).toHaveClass('flex-row')
  })

  it('edit 标题居中', () => {
    mockViewport(true)
    renderModal({ variant: 'edit' })
    expect(screen.getByText('标题')).toHaveClass('text-center')
  })
})

describe('Modal 头部两栏（标题 / 顶部行 / 右侧动作 / X）', () => {
  it('h2 只放标题：headerTop 与 titleAction 都在标题元素之外', () => {
    mockViewport(true)
    renderModal({
      variant: 'content',
      title: '变更标题',
      headerTop: <span>链接行</span>,
      titleAction: <span>进行中</span>,
    })
    const heading = screen.getByRole('heading', { name: '变更标题' })
    expect(heading.tagName).toBe('H2')
    expect(heading).not.toHaveTextContent('链接行')
    expect(heading).not.toHaveTextContent('进行中')
    expect(screen.getByText('链接行').closest('h2')).toBeNull()
    expect(screen.getByText('进行中').closest('h2')).toBeNull()
  })

  it('有 headerTop 时 X 与头部第一行顶对齐；没有时与标题行居中', () => {
    mockViewport(true)
    const withTop = renderModal({ variant: 'content', headerTop: <span>链接行</span> })
    // 两栏网格是标题元素的最近 grid 祖先（DialogHeader 本身是 flex-col）。
    const topGrid = screen.getByRole('heading', { name: '标题' }).closest('[class*="grid-cols-"]')
    expect(topGrid).toHaveClass('items-start')
    withTop.unmount()

    renderModal({ variant: 'content' })
    const plainGrid = screen.getByRole('heading', { name: '标题' }).closest('[class*="grid-cols-"]')
    expect(plainGrid).toHaveClass('items-center')
  })

  it('说明与补充行在两栏网格之外、占满整宽（不参与 X 居中）', () => {
    mockViewport(true)
    const { container } = renderModal({
      variant: 'content',
      title: '会话标题',
      description: <span>说明行</span>,
      headerExtra: <span>复制对话引用</span>,
    })
    // 对话框渲染在 portal 里，不在 render 的 container 上。
    const grid = container.ownerDocument.querySelector('[class*="grid-cols-"]')
    expect(grid).not.toBeNull()
    expect(grid?.contains(screen.getByText('说明行'))).toBe(false)
    expect(grid?.contains(screen.getByText('复制对话引用'))).toBe(false)
  })

  it('confirm / edit 没有 X，也不切两栏网格', () => {
    mockViewport(true)
    const { container } = renderModal({ variant: 'confirm', description: <span>说明行</span> })
    expect(container.querySelector('[role="dialog"] header > div')).toBeNull()
  })
})

describe('Modal 桌面关闭路径', () => {
  it('content 点遮罩关闭', async () => {
    mockViewport(true)
    const { onOpenChange } = renderModal({ variant: 'content' })
    await waitForOutsideListener()
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('content maskClosable=false 时点遮罩不关闭', async () => {
    mockViewport(true)
    const { onOpenChange } = renderModal({ variant: 'content', maskClosable: false })
    await waitForOutsideListener()
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('content busy 时点遮罩不关闭', async () => {
    mockViewport(true)
    const { onOpenChange } = renderModal({ variant: 'content', busy: true })
    await waitForOutsideListener()
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('confirm 点遮罩不关闭', async () => {
    mockViewport(true)
    const { onOpenChange } = renderModal({ variant: 'confirm' })
    await waitForOutsideListener()
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('edit 点遮罩不关闭', async () => {
    mockViewport(true)
    const { onOpenChange } = renderModal({ variant: 'edit' })
    await waitForOutsideListener()
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('遮罩上右键不关闭', async () => {
    mockViewport(true)
    const { onOpenChange } = renderModal({ variant: 'content' })
    await waitForOutsideListener()
    fireEvent.pointerDown(document.body, { button: 2 })
    fireEvent.mouseDown(document.body, { button: 2 })
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('点弹层内部不关闭', async () => {
    mockViewport(true)
    const { onOpenChange } = renderModal({ variant: 'content' })
    await waitForOutsideListener()
    fireEvent.pointerDown(screen.getByRole('dialog'))
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('焦点移出（切到别的窗口）不关闭', async () => {
    mockViewport(true)
    const { onOpenChange } = renderModal({ variant: 'content' })
    await waitForOutsideListener()
    // Radix 监听的是 focusin，不是不冒泡的 focus；用错事件会让这条断言恒真。
    fireEvent.focusIn(document.body)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('X 触发关闭', () => {
    mockViewport(true)
    const { onOpenChange } = renderModal({ variant: 'content' })
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})

describe('Modal 手机关闭路径', () => {
  it('busy 时点遮罩不关闭', () => {
    mockViewport(false)
    const { onOpenChange } = renderModal({ variant: 'content', busy: true })
    fireEvent.pointerDown(document.body)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('系统返回键关闭', () => {
    mockViewport(false)
    const { onOpenChange } = renderModal({ variant: 'content' })
    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('busy 时系统返回键不关闭', () => {
    mockViewport(false)
    const { onOpenChange } = renderModal({ variant: 'content', busy: true })
    // handler 一定注册（Drawer 打开就注册）；消费后 Modal 因 busy 忽略，不触发 onOpenChange。
    expect(consumeOverlayBack()).toBe(true)
    expect(onOpenChange).not.toHaveBeenCalled()
  })
})

describe('Modal 两层嵌套', () => {
  it('返回键只关最上层，下层保持打开', () => {
    mockViewport(false)
    const parentClose = vi.fn()
    const childClose = vi.fn()
    render(
      <>
        <Modal open onOpenChange={parentClose} title="关闭任务">
          父层
        </Modal>
        <Modal open onOpenChange={childClose} title="只读演示账号">
          子层
        </Modal>
      </>,
    )

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(childClose).toHaveBeenCalledWith(false)
    expect(parentClose).not.toHaveBeenCalled()
  })
})

describe('Modal 初始焦点', () => {
  it('打开时焦点进内容容器，不落第一个按钮', () => {
    mockViewport(true)
    const { container } = render(
      <Modal open onOpenChange={vi.fn()} title="标题" footer={<Button>删除</Button>}>
        内容
      </Modal>,
    )
    const content = container.ownerDocument.querySelector('[role="dialog"]')
    expect(content).toBeTruthy()
    // 焦点应该在内容容器（tabIndex=-1）上，而不是 footer 的按钮
    expect(document.activeElement).not.toBe(screen.getByRole('button', { name: '删除' }))
  })
})

describe('Modal 去可见标题与地板', () => {
  it('titleHidden：桌面标题只给屏幕阅读器，X 仍在右上角可关闭', () => {
    mockViewport(true)
    renderModal({ variant: 'content', titleHidden: true })

    expect(screen.getByText('标题').closest('.sr-only')).not.toBeNull()
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
  })

  it('手机 confirm / edit 退出共享下限（fitContent），不再被 33vh 撑高', () => {
    mockViewport(false)
    renderModal({ variant: 'confirm' })
    expect(screen.getByRole('dialog')).toHaveClass('min-h-0')
  })
})

describe('嵌套弹层（子弹层）', () => {
  it('点外点时只有栈顶弹层关闭，父层保持', async () => {
    mockViewport(true)
    const parentOnOpenChange = vi.fn()
    const childOnOpenChange = vi.fn()
    render(
      <>
        <Modal open onOpenChange={parentOnOpenChange} variant="content" title="父层">
          父内容
        </Modal>
        <Modal open onOpenChange={childOnOpenChange} variant="content" title="子层">
          子内容
        </Modal>
      </>,
    )
    await waitForOutsideListener()
    fireEvent.pointerDown(document.body)
    expect(childOnOpenChange).toHaveBeenCalledWith(false)
    expect(parentOnOpenChange).not.toHaveBeenCalled()
  })

  it('子层关闭后，再点外点父层正常关闭', async () => {
    mockViewport(true)
    const parentOnOpenChange = vi.fn()
    const { rerender } = render(
      <>
        <Modal open onOpenChange={parentOnOpenChange} variant="content" title="父层">
          父内容
        </Modal>
        <Modal open onOpenChange={() => {}} variant="content" title="子层">
          子内容
        </Modal>
      </>,
    )
    await waitForOutsideListener()
    rerender(
      <Modal open onOpenChange={parentOnOpenChange} variant="content" title="父层">
        父内容
      </Modal>,
    )
    await waitForOutsideListener()
    fireEvent.pointerDown(document.body)
    expect(parentOnOpenChange).toHaveBeenCalledWith(false)
  })
})
