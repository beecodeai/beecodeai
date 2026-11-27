import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/services/local-runtime', () => ({
  localRuntime: {
    backupExport: vi.fn(),
    backupCancel: vi.fn(),
    openAppSettings: vi.fn(),
  },
}))

import { BACKUP_ACTIVE_FLAG, DataBackupDialog } from '@/pages/local/data-backup'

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

function renderDialog(value: ReturnType<typeof status>) {
  return render(
    <DataBackupDialog open onClose={() => undefined} status={value} refresh={async () => true} />,
  )
}

describe('数据备份对话框', () => {
  beforeEach(() => {
    localStorage.clear()
  })
  afterEach(() => {
    localStorage.clear()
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
})
