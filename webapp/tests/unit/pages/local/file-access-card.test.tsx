import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  requestFileAccess: vi.fn(),
  openAppSettings: vi.fn(),
}))

vi.mock('@/services/local-runtime', () => ({
  localRuntime: {
    requestFileAccess: mocks.requestFileAccess,
    openAppSettings: mocks.openAppSettings,
  },
}))

import { FileAccessCard } from '@/pages/local/file-access-card'
import type { LocalStoragePermissionState } from '@/services/local-runtime'

function renderCard(state: LocalStoragePermissionState) {
  const onChanged = vi.fn()
  render(<FileAccessCard state={state} onChanged={onChanged} />)
  return onChanged
}

describe('文件访问卡', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('可申请时先确认，再申请权限并刷新', async () => {
    mocks.requestFileAccess.mockResolvedValue(undefined)
    const onChanged = renderCard('prompt')
    expect(screen.getByText('未开启')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '开启' }))
    expect(await screen.findByText('开启文件访问')).toBeTruthy()

    const opens = screen.getAllByRole('button', { name: '开启' })
    fireEvent.click(opens[opens.length - 1])
    await waitFor(() => expect(mocks.requestFileAccess).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
  })

  it('已开启时点查看设置打开系统设置', async () => {
    mocks.openAppSettings.mockResolvedValue(undefined)
    renderCard('granted')
    expect(screen.getByText('已开启')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '查看设置' }))
    await waitFor(() => expect(mocks.openAppSettings).toHaveBeenCalledTimes(1))
  })

  it('系统不再弹窗时只换按钮，说明仍用未开启那句', async () => {
    mocks.openAppSettings.mockResolvedValue(undefined)
    renderCard('denied')
    expect(
      screen.getByText('开启后，智能体可以读取、修改和删除手机里的照片、文档和下载的文件等。'),
    ).toBeTruthy()
    expect(screen.queryByText(/系统设置里允许/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '去设置' }))
    await waitFor(() => expect(mocks.openAppSettings).toHaveBeenCalledTimes(1))
  })

  it('取消确认不申请权限', async () => {
    renderCard('prompt')
    fireEvent.click(screen.getByRole('button', { name: '开启' }))
    expect(await screen.findByText('开启文件访问')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(mocks.requestFileAccess).not.toHaveBeenCalled()
  })
})
