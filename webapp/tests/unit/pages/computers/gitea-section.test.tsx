import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'

const mocks = vi.hoisted(() => ({
  giteaStatus: vi.fn(),
  giteaConfigure: vi.fn(),
  giteaClear: vi.fn(),
  openGiteaSso: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    computer: {
      giteaStatus: mocks.giteaStatus,
      giteaConfigure: mocks.giteaConfigure,
      giteaClear: mocks.giteaClear,
    },
  }),
}))
vi.mock('@/utils/open-gitea-sso', () => ({ openGiteaSso: mocks.openGiteaSso }))

import { GiteaSection } from '@/pages/computers/gitea-section'

function statusValue(overrides: Record<string, unknown> = {}) {
  return {
    configured: false,
    username: undefined,
    teaInstalled: true,
    teaLoginConfigured: true,
    gitIdentityConfigured: true,
    warnings: [] as string[],
    ...overrides,
  }
}

function renderSection(overrides: Partial<ComponentProps<typeof GiteaSection>> = {}) {
  const props = {
    computerId: 1,
    ownerUserId: 1,
    myUserId: 1,
    isSuperAdmin: false,
    online: true,
    ...overrides,
  } as ComponentProps<typeof GiteaSection>
  return render(
    <MemoryRouter initialEntries={['/computers/1']}>
      <Routes>
        <Route path="/computers/1" element={<GiteaSection {...props} />} />
        <Route path="/git-config" element={<div>Git config page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('GiteaSection', () => {
  it('shows offline without calling the RPC', () => {
    renderSection({ online: false })
    expect(screen.getByText('电脑离线')).toBeInTheDocument()
    expect(mocks.giteaStatus).not.toHaveBeenCalled()
  })

  it('hides warnings before configuration', async () => {
    mocks.giteaStatus.mockResolvedValue(
      statusValue({ warnings: ['全局 git 身份与电脑所有者不一致'] }),
    )
    renderSection()

    expect(await screen.findByText('未配置')).toBeInTheDocument()
    expect(screen.queryByText(/全局 git 身份与电脑所有者不一致/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '配置 Gitea 身份' })).toBeInTheDocument()
  })

  it('shows independent facts and raw warnings once configured', async () => {
    mocks.giteaStatus.mockResolvedValue(
      statusValue({
        configured: true,
        username: 'zhang-a1',
        teaLoginConfigured: false,
        gitIdentityConfigured: false,
        warnings: ['tea 登录未写入，PR 相关功能暂不可用'],
      }),
    )
    renderSection()

    expect(await screen.findByText('已配置：zhang-a1')).toBeInTheDocument()
    expect(screen.getByText(/git 身份 与电脑所有者不一致/)).toBeInTheDocument()
    expect(screen.getByText(/tea 登录 未配置/)).toBeInTheDocument()
    expect(screen.getByText(/tea 登录未写入，PR 相关功能暂不可用/)).toBeInTheDocument()
  })

  it('shows role-appropriate text for gitea_not_configured', async () => {
    mocks.giteaStatus.mockResolvedValue(statusValue())
    mocks.giteaConfigure.mockRejectedValue(
      new SdkError('请先在系统管理 → Git 配置中完成 Gitea 配置', 409, 'gitea_not_configured'),
    )

    const { unmount } = renderSection({ isSuperAdmin: false })
    fireEvent.click(await screen.findByRole('button', { name: '配置 Gitea 身份' }))
    expect(await screen.findByText('Gitea 尚未配置，请联系管理员')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '去 Git 配置' })).not.toBeInTheDocument()
    unmount()

    renderSection({ isSuperAdmin: true })
    fireEvent.click(await screen.findByRole('button', { name: '配置 Gitea 身份' }))
    expect(
      await screen.findByText(/请先在系统管理 → Git 配置中完成 Gitea 配置/),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '去 Git 配置' })).toBeInTheDocument()
  })

  it('offers 去 Gitea only to the device owner when the account has no Gitea user', async () => {
    mocks.giteaStatus.mockResolvedValue(statusValue())
    mocks.giteaConfigure.mockRejectedValue(
      new SdkError(
        '请让电脑所有者先在「我的 → Gitea」登录一次，建立 Gitea 账号',
        409,
        'gitea_user_not_found',
      ),
    )

    renderSection({ myUserId: 1, ownerUserId: 2 })
    fireEvent.click(await screen.findByRole('button', { name: '配置 Gitea 身份' }))
    expect(await screen.findByText(/请让电脑所有者先在/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '去 Gitea' })).not.toBeInTheDocument()
  })

  it('reports an incomplete clear with a retry entry', async () => {
    mocks.giteaStatus.mockResolvedValue(statusValue({ configured: true, username: 'zhang-a1' }))
    mocks.giteaClear.mockResolvedValue({
      ok: true,
      tokenRevoked: true,
      deviceCleared: false,
      warnings: ['本机凭据未完全清除，请稍后重试'],
    })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: '清除 Gitea 身份' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除 Gitea 身份' }))

    await waitFor(() => expect(mocks.giteaClear).toHaveBeenCalledWith({ computerId: 1 }))
    expect(await screen.findByText(/本机凭据未清干净/)).toBeInTheDocument()
    expect(screen.getByText('重试清除')).toBeInTheDocument()
  })

  it('keeps status-read failures separate and reloads on retry', async () => {
    mocks.giteaStatus.mockRejectedValueOnce(new SdkError('电脑离线', 503, 'ComputerOffline'))
    mocks.giteaStatus.mockResolvedValue(statusValue())
    renderSection()

    expect(await screen.findByText('电脑离线（错误码：ComputerOffline）')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('未配置')).toBeInTheDocument()
  })

  it('shows loading and hides the action button on the first frame', () => {
    mocks.giteaStatus.mockReturnValue(new Promise(() => {}))
    renderSection()

    expect(screen.getByText('正在读取…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '配置 Gitea 身份' })).not.toBeInTheDocument()
  })

  it('keeps the clear result visible when the follow-up status read fails', async () => {
    mocks.giteaStatus
      .mockResolvedValueOnce(statusValue({ configured: true, username: 'zhang-a1' }))
      .mockRejectedValue(new SdkError('电脑离线', 503, 'ComputerOffline'))
    mocks.giteaClear.mockResolvedValue({
      ok: true,
      tokenRevoked: true,
      deviceCleared: false,
      warnings: ['电脑端配置未清除：电脑离线'],
    })
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: '清除 Gitea 身份' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除 Gitea 身份' }))

    await waitFor(() => expect(mocks.giteaClear).toHaveBeenCalledWith({ computerId: 1 }))
    expect(await screen.findByText('电脑离线（错误码：ComputerOffline）')).toBeInTheDocument()
    expect(screen.getByText(/本机凭据未清干净/)).toBeInTheDocument()
    expect(screen.getByText('重试清除')).toBeInTheDocument()
    expect(screen.getByText(/电脑端配置未清除/)).toBeInTheDocument()
  })

  it('surfaces a clear failure instead of leaving it behind the drawer', async () => {
    mocks.giteaStatus.mockResolvedValue(statusValue({ configured: true, username: 'zhang-a1' }))
    mocks.giteaClear.mockRejectedValue(
      new SdkError('撤销 Gitea 令牌失败', 502, 'gitea_token_revoke_failed'),
    )
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: '清除 Gitea 身份' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '清除 Gitea 身份' }))

    expect(await screen.findByText(/撤销 Gitea 令牌失败/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '清除 Gitea 身份' })).toBeInTheDocument()
  })
})
