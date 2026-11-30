import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PickerModal } from '@/components/picker-modal'
import { consumeOverlayBack } from '@/navigation/overlay-back'

/**
 * 选择器的两种外壳（批次 4）：
 * - 桌面有触发元素 → 贴着它展开浮层，不再是底部面板；
 * - 桌面没有触发元素（程序化打开）→ 512 居中对话框，也不退回底部面板；
 * - 手机 → 原来的底部面板，补 Esc 和 Android 返回键。
 *
 * 浮层定位（贴住锚点）由 Radix 负责，几何在真实浏览器证据里量。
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

const items = [
  { id: 1, label: '艺爪科技' },
  { id: 2, label: '外包团队' },
]

function renderPicker(desktop: boolean, withAnchor: boolean) {
  mockViewport(desktop)
  const onClose = vi.fn()
  const anchor = document.createElement('button')
  document.body.appendChild(anchor)
  const anchorRef = withAnchor ? { current: anchor } : undefined
  render(
    <PickerModal
      visible
      title="选择团队"
      items={items}
      anchorRef={anchorRef}
      onSelect={() => {}}
      onClose={onClose}
    />,
  )
  return { onClose, anchor }
}

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  document.body.style.overflow = ''
  while (consumeOverlayBack()) {
    // 清空覆盖层注册表
  }
})

describe('PickerModal 的桌面外壳', () => {
  it('有锚点时贴着触发元素展开浮层，不渲染底部面板', async () => {
    renderPicker(true, true)
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('选择团队')
    expect(dialog).toHaveTextContent('艺爪科技')
    expect(document.querySelector('.rounded-t-2xl')).toBeNull()
  })

  it('无锚点打开的对话框，在搜索框输入后仍是对话框（不会变形为浮层）', async () => {
    mockViewport(true)
    render(
      <PickerModal
        visible
        title="选择团队"
        items={items}
        searchable
        onSelect={() => {}}
        onClose={() => {}}
      />,
    )
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('艺爪科技')

    const search = screen.getByRole('textbox')
    fireEvent.change(search, { target: { value: '外' } })

    // 搜索触发重渲染：锚点不能在后续渲染里重取，否则会贴住搜索框变成浮层。
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
    expect(document.querySelector('[data-radix-popper-content-wrapper]')).toBeNull()
    expect(screen.getByRole('dialog')).toHaveTextContent('外包团队')
  })

  it('没有锚点时用 512 居中对话框（右上角 X），不退回底部面板', async () => {
    renderPicker(true, false)
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('艺爪科技')
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
    expect(document.querySelector('.rounded-t-2xl')).toBeNull()
  })
})

describe('PickerModal 的手机外壳', () => {
  it('复用共享 Drawer（底部面板），Esc 关闭', async () => {
    const { onClose } = renderPicker(false, false)
    const dialog = await screen.findByRole('dialog', { name: '选择团队' })
    // 共享外壳：vaul 的抽屉容器 + 拉手，不再是手写 portal。
    expect(dialog).toHaveAttribute('data-vaul-drawer')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('Android 返回键关闭', async () => {
    const { onClose } = renderPicker(false, false)
    await screen.findByRole('dialog', { name: '选择团队' })
    expect(consumeOverlayBack()).toBe(true)
    expect(onClose).toHaveBeenCalled()
  })
})
