import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ActionSheet } from '@/components/attachment-preview/action-sheet'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'

/**
 * 操作面板的两种外壳（批次 4）：
 * - 桌面有触发元素 → 贴着被点的链接 / 文件行展开紧凑菜单；
 * - 桌面没有触发元素（无法预览的文件自动分流）→ 居中对话框；
 * - 手机 → 原来的底部抽屉。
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

const linkTarget = {
  kind: 'link' as const,
  href: 'https://example.com/report',
  label: '季度报告',
  actions: ['copy-link' as const],
}

afterEach(() => {
  cleanup()
  useActionSheetStore.getState().close()
  document.body.innerHTML = ''
})

describe('ActionSheet 的桌面外壳', () => {
  it('有触发元素时展开浮层菜单，不渲染底部抽屉', async () => {
    mockViewport(true)
    const anchor = document.createElement('button')
    document.body.appendChild(anchor)
    useActionSheetStore.getState().request(linkTarget, anchor)
    render(<ActionSheet />)

    const menu = await screen.findByRole('dialog')
    expect(menu).toHaveTextContent('季度报告')
    expect(menu).toHaveTextContent('https://example.com/report')
    // 浮层里是紧凑菜单行，不是抽屉的大按钮
    expect(menu.className).not.toContain('rounded-t-2xl')
  })

  it('没有触发元素时用居中对话框', async () => {
    mockViewport(true)
    useActionSheetStore.getState().request({
      kind: 'file',
      attachmentSrc: 'mention://attachment/1.pdf',
      filename: '说明.pdf',
      typeFilename: '1.pdf',
      actions: ['download', 'copy-link', 'copy-reference'],
    })
    render(<ActionSheet />)

    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('文件操作')
    expect(dialog).toHaveTextContent('说明.pdf')
    expect(screen.getByRole('button', { name: '关闭' })).toBeInTheDocument()
  })
})

describe('ActionSheet 的手机外壳', () => {
  it('仍是底部抽屉', async () => {
    mockViewport(false)
    useActionSheetStore.getState().request(linkTarget, document.body)
    render(<ActionSheet />)

    const sheet = await screen.findByText('季度报告')
    expect(sheet).toBeInTheDocument()
    // vaul 抽屉：底部贴合、圆角、z-50；浮层是 Radix Popper，不是这个容器。
    expect(document.querySelector('.fixed.inset-x-0.bottom-0.rounded-t-xl')).not.toBeNull()
  })
})
