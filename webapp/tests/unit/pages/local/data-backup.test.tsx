import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { consumeOverlayBack } from '@/navigation/overlay-back'

vi.mock('@/services/local-runtime', () => ({
  localRuntime: {
    backupExport: vi.fn(),
    backupCancel: vi.fn(),
    openAppSettings: vi.fn(),
  },
}))

import { BACKUP_ACTIVE_FLAG, DataBackupDialog } from '@/pages/local/data-backup'
import { localRuntime } from '@/services/local-runtime'

function status(overrides: Record<string, unknown> = {}) {
  return {
    state: 'running',
    phase: 'writing',
    progress: { processed: 10, total: 100 },
    displayPath: null,
    error: null,
    lastResult: null,
    ...overrides,
  } as never
}

function renderDialog(value: ReturnType<typeof status>, onClose = vi.fn()) {
  return render(
    <DataBackupDialog open onClose={onClose} status={value} refresh={async () => true} />,
  )
}

/** 卸载后清空覆盖层注册表，避免用例之间互相消费（处理器要靠卸载注销）。 */
function clearOverlayHandlers() {
  cleanup()
  while (consumeOverlayBack()) {
    // 一次性消费掉残留的处理器
  }
}

describe('数据备份对话框', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    localStorage.clear()
    clearOverlayHandlers()
  })

  it('文件写完但服务没起来时，恢复服务这一步不算完成', () => {
    localStorage.setItem(BACKUP_ACTIVE_FLAG, '1')
    renderDialog(
      status({
        state: 'failed',
        phase: 'restoring',
        displayPath: '下载/BeecodeAI/backup-1.enc',
        error: '本机服务没有启动',
        lastResult: 'saved_service_down',
      }),
    )
    expect(screen.getByText('恢复服务 · 未启动')).toBeInTheDocument()
    expect(
      screen.getByText('备份已保存，但本机服务没有启动。请到启动页启动服务。'),
    ).toBeInTheDocument()
  })

  it('恢复服务阶段不能取消导出', () => {
    renderDialog(status({ state: 'running', phase: 'restoring' }))
    expect(screen.getByRole('button', { name: '取消导出' })).toBeDisabled()
  })

  it('写入文件阶段仍可取消导出', () => {
    renderDialog(status({ state: 'running', phase: 'writing' }))
    expect(screen.getByRole('button', { name: '取消导出' })).toBeEnabled()
  })

  it('导出进度按 MiB / GiB 显示已处理量', () => {
    renderDialog(
      status({
        state: 'running',
        phase: 'writing',
        progress: { processed: 512 * 1024 * 1024, total: 1024 * 1024 * 1024 },
      }),
    )
    expect(screen.getByText(/已处理 512\.0 MiB \/ 1\.0 GiB/)).toBeInTheDocument()
  })
})
describe('数据备份关闭路径', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    localStorage.clear()
    clearOverlayHandlers()
    vi.clearAllMocks()
  })

  it('表单态点 X 关闭，返回键与 X 同行为', () => {
    const onClose = vi.fn()
    renderDialog(status({ state: 'failed', phase: 'writing', lastResult: 'error' }), onClose)
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('完成态点 X 关闭，返回键与 X 同行为', () => {
    localStorage.setItem(BACKUP_ACTIVE_FLAG, '1')
    const onClose = vi.fn()
    renderDialog(status({ state: 'done', phase: 'restoring' }), onClose)
    expect(screen.getByRole('button', { name: '完成' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('失败态点 X 关闭，返回键与 X 同行为', () => {
    localStorage.setItem(BACKUP_ACTIVE_FLAG, '1')
    const onClose = vi.fn()
    renderDialog(status({ state: 'failed', phase: 'writing', lastResult: 'error' }), onClose)
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(onClose).toHaveBeenCalledTimes(1)

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('导出中点 X 弹取消确认，而不是直接关闭', () => {
    const onClose = vi.fn()
    renderDialog(status({ state: 'running', phase: 'writing' }), onClose)
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(screen.getByText('取消导出？')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('恢复服务中：X 禁用、返回键不关闭', () => {
    const onClose = vi.fn()
    renderDialog(status({ state: 'running', phase: 'restoring' }), onClose)
    expect(screen.getByRole('button', { name: '关闭' })).toBeDisabled()

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('恢复服务中打开取消确认时，弹层里的取消导出禁用', () => {
    const onClose = vi.fn()
    const view = renderDialog(status({ state: 'running', phase: 'writing' }), onClose)
    fireEvent.click(screen.getByRole('button', { name: '取消导出' }))
    expect(screen.getByText('取消导出？')).toBeInTheDocument()

    view.rerender(
      <DataBackupDialog
        open
        onClose={onClose}
        status={status({ state: 'running', phase: 'restoring' })}
        refresh={async () => true}
      />,
    )
    expect(screen.getAllByRole('button', { name: '取消导出' }).at(-1)).toBeDisabled()
  })

  it('正在取消时：X 禁用、返回键不关闭', async () => {
    vi.mocked(localRuntime.backupCancel).mockReturnValue(new Promise(() => undefined))
    const onClose = vi.fn()
    renderDialog(status({ state: 'running', phase: 'writing' }), onClose)

    fireEvent.click(screen.getByRole('button', { name: '取消导出' }))
    const dialogCancel = screen
      .getAllByRole('button', { name: '取消导出' })
      .at(-1) as HTMLButtonElement
    fireEvent.click(dialogCancel)

    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByLabelText('关闭')).toBeDisabled()

    act(() => {
      expect(consumeOverlayBack()).toBe(true)
    })
    expect(onClose).not.toHaveBeenCalled()
  })
})
