import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

/**
 * Popover 的契约（技术设计 §1.6）：
 * - 触发器点击展开、Esc / 点外部关闭；
 * - 关闭后焦点回到触发元素；
 * - 默认宽度 w-72、默认 align=start、层级 z-[70]（高于 Modal 50 / Picker 60）。
 *
 * Radix 自身的定位、碰撞翻转由它自己的测试覆盖；这里只锁我们的默认值。
 */

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function Harness({ onOpenChange }: { onOpenChange?: (open: boolean) => void } = {}) {
  return (
    <Popover onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button>打开菜单</Button>
      </PopoverTrigger>
      <PopoverContent>
        <button type="button">菜单项</button>
      </PopoverContent>
    </Popover>
  )
}

describe('Popover', () => {
  it('点触发器展开内容，默认宽度与层级', async () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: '打开菜单' }))
    const content = await screen.findByRole('dialog')
    expect(content).toHaveTextContent('菜单项')
    expect(content.className).toContain('w-72')
    expect(content.className).toContain('z-[70]')
    expect(content.getAttribute('data-align')).toBe('start')
  })

  it('Esc 关闭，焦点回到触发元素', async () => {
    const onOpenChange = vi.fn()
    render(<Harness onOpenChange={onOpenChange} />)
    const trigger = screen.getByRole('button', { name: '打开菜单' })
    fireEvent.click(trigger)
    await screen.findByRole('dialog')

    fireEvent.keyDown(document, { key: 'Escape' })

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  // 点外部关闭依赖 Radix 的 DismissableLayer 在 document 上派发自定义事件，
  // jsdom 跑不通（已实测：监听已注册、事件已冒泡，但 Radix 的自定义事件不触发）。
  // 这条在真实浏览器证据里验证（批次 4 §验收），不在这里假装覆盖。

  it('宽度可由调用点覆盖', async () => {
    render(
      <Popover defaultOpen>
        <PopoverTrigger asChild>
          <Button>打开菜单</Button>
        </PopoverTrigger>
        <PopoverContent className="w-56 p-0">内容</PopoverContent>
      </Popover>,
    )
    const content = await screen.findByRole('dialog')
    expect(content.className).toContain('w-56')
    expect(content.className).not.toContain('w-72')
  })
})
