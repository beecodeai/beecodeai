import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Button, Dialog, DialogContent, DialogTitle } from '@/components/ui'

function renderDialog(onOpenChange = vi.fn()) {
  render(
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>标题</DialogTitle>
        <Button onClick={() => onOpenChange(false)}>取消</Button>
      </DialogContent>
    </Dialog>,
  )
  return onOpenChange
}

describe('DialogContent 默认关闭行为', () => {
  it('不渲染右上角关闭按钮', () => {
    renderDialog()
    expect(screen.queryByRole('button', { name: '关闭' })).toBeNull()
  })

  it('点遮罩 / 点击外部不关闭，只能通过对话框内按钮离开', () => {
    const onOpenChange = renderDialog()
    fireEvent.pointerDown(document.body)
    fireEvent.mouseDown(document.body)
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('取消按钮触发关闭', () => {
    const onOpenChange = renderDialog()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
