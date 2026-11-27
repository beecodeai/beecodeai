import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { consumeOverlayBack } from '@/navigation/overlay-back'
import { RepoSyncAddSheet } from '@/pages/repos/repo-sync-add-sheet'

/** 卸载后清空覆盖层注册表，避免用例之间互相消费（处理器要靠卸载注销）。 */
function clearOverlayHandlers() {
  cleanup()
  while (consumeOverlayBack()) {
    // 一次性消费掉残留的处理器
  }
}

describe('添加同步目标（整页层）', () => {
  afterEach(() => {
    clearOverlayHandlers()
  })

  it('点 X 关闭，返回键同样关闭', () => {
    const onClose = vi.fn()
    render(<RepoSyncAddSheet open serverError="" onClose={onClose} onRequestConfirm={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('头部只有一个关闭出口，不再有底部取消', () => {
    render(<RepoSyncAddSheet open serverError="" onClose={vi.fn()} onRequestConfirm={vi.fn()} />)
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()
    expect(screen.getByRole('button', { name: '添加同步目标' })).toBeInTheDocument()
  })
})
