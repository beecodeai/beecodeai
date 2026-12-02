import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Drawer, DrawerContent, DrawerTitle } from '@/components/ui/drawer'
import { consumeOverlayBack } from '@/navigation/overlay-back'

// 覆盖层注册表是模块级单例：每个用例后卸载组件并清空，避免用例之间互相消费。
afterEach(() => {
  cleanup()
  while (consumeOverlayBack()) {
    // 清空注册表
  }
})

function Sheet({
  open,
  onOpenChange,
  title,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
}) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent aria-describedby={undefined}>
        <DrawerTitle>{title}</DrawerTitle>
      </DrawerContent>
    </Drawer>
  )
}

describe('DrawerContent', () => {
  it('uses the shared height limits and safe-area padding', () => {
    render(
      <Drawer open>
        <DrawerContent data-testid="drawer" aria-describedby={undefined}>
          <DrawerTitle>测试 Sheet</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    )

    const drawer = screen.getByTestId('drawer')
    expect(drawer).toHaveClass('min-h-[33vh]', 'max-h-[70vh]')
    expect(drawer).toHaveStyle({
      paddingBottom: 'max(var(--safe-area-bottom), 0px)',
      paddingLeft: 'max(var(--safe-area-left), 0px)',
      paddingRight: 'max(var(--safe-area-right), 0px)',
    })
  })
})

describe('Drawer overlay class', () => {
  it('overlayClassName 透传；不传时仍是默认 50%', () => {
    const { unmount } = render(
      <Drawer open>
        <DrawerContent
          data-testid="drawer"
          aria-describedby={undefined}
          overlayClassName="bg-black/35"
        >
          <DrawerTitle>测试</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    )
    expect(document.querySelector('.fixed.inset-0.z-50')?.className).toContain('bg-black/35')
    unmount()

    render(
      <Drawer open>
        <DrawerContent data-testid="drawer" aria-describedby={undefined}>
          <DrawerTitle>测试</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    )
    expect(document.querySelector('.fixed.inset-0.z-50')?.className).toContain('bg-black/50')
  })
})

describe('Drawer overlay back', () => {
  it('consumes the system back and closes the open drawer', () => {
    const onOpenChange = vi.fn()
    render(<Sheet open onOpenChange={onOpenChange} title="抽屉" />)

    let consumed = false
    act(() => {
      consumed = consumeOverlayBack()
    })

    expect(consumed).toBe(true)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('unregisters once the drawer closes', () => {
    function Controlled() {
      const [open, setOpen] = useState(true)
      return <Sheet open={open} onOpenChange={setOpen} title="抽屉" />
    }
    render(<Controlled />)

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(consumeOverlayBack()).toBe(false)
  })

  it('does not consume while the drawer is closed', () => {
    render(<Sheet open={false} onOpenChange={vi.fn()} title="已关闭" />)

    expect(consumeOverlayBack()).toBe(false)
  })

  it('does not consume when open without onOpenChange', () => {
    render(
      <Drawer open>
        <DrawerContent aria-describedby={undefined}>
          <DrawerTitle>无回调</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    )

    expect(consumeOverlayBack()).toBe(false)
  })

  it('closes only the top-most drawer when two are open', () => {
    const parentClose = vi.fn()
    const childClose = vi.fn()
    render(
      <>
        <Sheet open onOpenChange={parentClose} title="父" />
        <Sheet open onOpenChange={childClose} title="子" />
      </>,
    )

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(childClose).toHaveBeenCalledWith(false)
    expect(parentClose).not.toHaveBeenCalled()
  })

  it('keeps registration stable when an inline onOpenChange identity changes', () => {
    const childClose = vi.fn()
    function Harness() {
      const [tick, setTick] = useState(0)
      return (
        <>
          <button type="button" onClick={() => setTick((value) => value + 1)}>
            重渲染 {tick}
          </button>
          <Sheet open onOpenChange={() => {}} title="父" />
          <Sheet open onOpenChange={childClose} title="子" />
        </>
      )
    }
    render(<Harness />)

    // 两个抽屉都打开时 Radix 会把抽屉外的内容标记 aria-hidden，按钮只能按文本取。
    fireEvent.click(screen.getByText(/重渲染/))
    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(childClose).toHaveBeenCalledOnce()
  })
})

describe('DrawerContent fitContent', () => {
  it('退出下限：只留 70vh 上限，不再带 33vh', () => {
    render(
      <Drawer open>
        <DrawerContent data-testid="drawer" fitContent aria-describedby={undefined}>
          <DrawerTitle>短弹层</DrawerTitle>
        </DrawerContent>
      </Drawer>,
    )

    const drawer = screen.getByTestId('drawer')
    expect(drawer).toHaveClass('min-h-0', 'max-h-[70vh]')
    expect(drawer).not.toHaveClass('min-h-[33vh]')
  })
})
