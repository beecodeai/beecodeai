import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GiteaStatus } from '@/lib/schemas/gitea-api'
import { SdkError } from '@/lib/sdk/errors'

const mocks = vi.hoisted(() => ({
  giteaStatus: vi.fn(),
  giteaConfigure: vi.fn(),
  giteaClear: vi.fn(),
  openGiteaSso: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}))

vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: mocks.toastSuccess } }))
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

function statusValue(overrides: Partial<GiteaStatus> = {}): GiteaStatus {
  return {
    status: 'not-configured',
    tea: 'missing',
    gitIdentity: 'unset',
    messages: [],
    ...overrides,
  }
}

function readyValue(overrides: Partial<GiteaStatus> = {}): GiteaStatus {
  return statusValue({
    status: 'ready',
    giteaUsername: 'acceptance-admin-1',
    tea: 'loggedIn',
    gitIdentity: 'setOwner',
    ...overrides,
  })
}

function sectionTree(overrides: Partial<ComponentProps<typeof GiteaSection>> = {}) {
  const props = {
    computerId: 1,
    ownerUserId: 1,
    myUserId: 1,
    isSuperAdmin: false,
    ownerDisplayName: 'Acceptance Admin',
    online: true,
    ...overrides,
  } as ComponentProps<typeof GiteaSection>
  return (
    <MemoryRouter initialEntries={['/computers/1']}>
      <Routes>
        <Route path="/computers/1" element={<GiteaSection {...props} />} />
        <Route path="/git-config" element={<div>Git config page</div>} />
      </Routes>
    </MemoryRouter>
  )
}

function renderSection(overrides: Partial<ComponentProps<typeof GiteaSection>> = {}) {
  return render(sectionTree(overrides))
}

async function openSheet() {
  fireEvent.click(await screen.findByRole('button', { name: 'Gitea 身份' }))
  return screen.findByRole('dialog')
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('GiteaSection 卡片', () => {
  it('离线时只显示电脑离线且不发 RPC', () => {
    renderSection({ online: false })
    expect(screen.getByText('电脑离线')).toBeInTheDocument()
    expect(mocks.giteaStatus).not.toHaveBeenCalled()
  })

  it('ready：卡片写已连接 Gitea + 能力行，账号只在 Sheet 详情', async () => {
    mocks.giteaStatus.mockResolvedValue(readyValue())
    renderSection()

    const card = await screen.findByRole('button', { name: 'Gitea 身份' })
    await waitFor(() => expect(card).toHaveTextContent('已连接 Gitea'))
    expect(card).toHaveTextContent('可推代码、可开 PR')
    expect(card).not.toHaveTextContent('acceptance-admin-1')

    const sheet = await openSheet()
    expect(within(sheet).getByText('acceptance-admin-1')).toBeInTheDocument()
    expect(within(sheet).getByText('Acceptance Admin')).toBeInTheDocument()
    expect(within(sheet).getByText('已设置（与电脑所有者一致）')).toBeInTheDocument()
    expect(within(sheet).getByText('已登录')).toBeInTheDocument()
  })

  it('partial：可推代码但 PR 功能不可用，用琥珀提示', async () => {
    mocks.giteaStatus.mockResolvedValue(
      statusValue({ status: 'partial', tea: 'installed', gitIdentity: 'setOwner' }),
    )
    renderSection()
    const card = await screen.findByRole('button', { name: 'Gitea 身份' })
    await waitFor(() => expect(card).toHaveTextContent('可推代码；PR 功能不可用'))
  })

  it('未配置：卡片写未配置，Sheet 隐藏配置前必然的 tea warning、保留清除 warning', async () => {
    mocks.giteaStatus.mockResolvedValue(
      statusValue({
        messages: [
          { level: 'warning', code: 'gitea_tea_missing', message: 'tea 未安装，PR 功能不可用' },
          {
            level: 'warning',
            code: 'gitea_token_not_revoked',
            message: '本机已清除，但 Gitea 远端令牌未撤销',
          },
        ],
      }),
    )
    renderSection()

    const card = await screen.findByRole('button', { name: 'Gitea 身份' })
    await waitFor(() => expect(card).toHaveTextContent('未配置'))

    const sheet = await openSheet()
    expect(within(sheet).getByText('尚未配置')).toBeInTheDocument()
    expect(within(sheet).queryByText(/tea 未安装/)).not.toBeInTheDocument()
    expect(within(sheet).getByText(/本机已清除/)).toBeInTheDocument()
  })
})

describe('GiteaSection 配置中', () => {
  it('点击即配置中、期间不轮询；拿到 configuring 后 3s 轮询，离开即停', async () => {
    vi.useFakeTimers()
    let resolveConfigure: (value: GiteaStatus) => void = () => {}
    mocks.giteaStatus.mockResolvedValueOnce(statusValue()) // 首帧读取
    mocks.giteaConfigure.mockImplementation(
      () =>
        new Promise<GiteaStatus>((resolve) => {
          resolveConfigure = resolve
        }),
    )
    renderSection()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    const card = screen.getByRole('button', { name: 'Gitea 身份' })
    fireEvent.click(card)
    const sheet = screen.getByRole('dialog')
    fireEvent.click(within(sheet).getByRole('button', { name: '配置 Gitea 身份' }))

    // RPC 飞行期间本地 pending：卡片配置中，还没有轮询
    expect(screen.getByText('正在配置…')).toBeInTheDocument()
    expect(card).toHaveTextContent('配置中…')
    await vi.advanceTimersByTimeAsync(9_000)
    expect(mocks.giteaStatus).toHaveBeenCalledTimes(1)

    // 拿到 configuring 后才轮询，并按 step 换文案
    mocks.giteaStatus.mockResolvedValue(statusValue({ status: 'configuring', step: 'tea-install' }))
    await act(async () => {
      resolveConfigure(statusValue({ status: 'configuring', step: 'netrc' }))
    })
    expect(screen.getByText('正在写入本机凭据…')).toBeInTheDocument()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })
    expect(screen.getByText('正在安装 tea（约 27 MiB）…')).toBeInTheDocument()

    // 离开 configuring 即停
    mocks.giteaStatus.mockResolvedValue(readyValue())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })
    expect(card).toHaveTextContent('已连接 Gitea')
    const calls = mocks.giteaStatus.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_000)
    })
    expect(mocks.giteaStatus.mock.calls.length).toBe(calls)
    vi.useRealTimers()
  })

  it('配置中关闭 Sheet 后卡片仍配置中且轮询继续', async () => {
    vi.useFakeTimers()
    mocks.giteaStatus.mockResolvedValue(statusValue({ status: 'configuring', step: 'tea-install' }))
    renderSection()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    const card = screen.getByRole('button', { name: 'Gitea 身份' })
    expect(card).toHaveTextContent('配置中…')
    fireEvent.click(card)
    expect(screen.getByRole('dialog')).toBeInTheDocument()

    await act(async () => {
      fireEvent.keyDown(window, { key: 'Escape' })
    })

    expect(card).toHaveTextContent('配置中…')
    const before = mocks.giteaStatus.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000)
    })
    expect(mocks.giteaStatus.mock.calls.length).toBeGreaterThan(before)
    vi.useRealTimers()
  })

  it('5 分钟硬上限：停止轮询、显示配置超时 + 刷新重开窗口', async () => {
    vi.useFakeTimers()
    mocks.giteaStatus.mockResolvedValue(statusValue({ status: 'configuring', step: 'tea-login' }))
    renderSection()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Gitea 身份' }))
    expect(screen.getByText('正在登录 tea…')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    })
    expect(screen.getByText('配置超时，请刷新/重试')).toBeInTheDocument()
    const calls = mocks.giteaStatus.mock.calls.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mocks.giteaStatus.mock.calls.length).toBe(calls)

    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(screen.getByText('正在登录 tea…')).toBeInTheDocument()
    vi.useRealTimers()
  })

  it('配置中离线也继续计时：离线到 5 分钟仍进配置超时', async () => {
    vi.useFakeTimers()
    mocks.giteaStatus.mockResolvedValue(statusValue({ status: 'configuring', step: 'tea-login' }))
    const view = renderSection()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    fireEvent.click(screen.getByRole('button', { name: 'Gitea 身份' }))
    expect(screen.getByText('正在登录 tea…')).toBeInTheDocument()

    // 电脑离线：保留 configuring，5 分钟硬上限继续计时
    view.rerender(sectionTree({ online: false }))
    expect(within(screen.getByRole('dialog')).getByText('电脑离线')).toBeInTheDocument()
    const calls = mocks.giteaStatus.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    })
    expect(
      within(screen.getByRole('dialog')).getByText('配置超时，请刷新/重试'),
    ).toBeInTheDocument()
    expect(mocks.giteaStatus.mock.calls.length).toBe(calls)
    vi.useRealTimers()
  })
})

describe('GiteaSection 失败', () => {
  it('user_not_found：owner 显示去 Gitea，且失败响应不再补一次 status 刷新', async () => {
    mocks.giteaStatus.mockResolvedValue(statusValue())
    mocks.giteaConfigure.mockResolvedValue(
      statusValue({
        messages: [
          {
            level: 'error',
            code: 'gitea_user_not_found',
            message: '请让电脑所有者先在「我的 → 内置 Gitea」登录一次，建立 Gitea 账号',
          },
        ],
      }),
    )
    renderSection({ myUserId: 1, ownerUserId: 1 })
    const sheet = await openSheet()
    fireEvent.click(within(sheet).getByRole('button', { name: '配置 Gitea 身份' }))

    expect(await within(sheet).findByText(/请让电脑所有者先在/)).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: '去 Gitea' })).toBeInTheDocument()
    expect(mocks.giteaStatus).toHaveBeenCalledTimes(1)
  })

  it('user_not_found：非 owner 不出现去 Gitea', async () => {
    mocks.giteaStatus.mockResolvedValue(statusValue())
    mocks.giteaConfigure.mockResolvedValue(
      statusValue({
        messages: [
          { level: 'error', code: 'gitea_user_not_found', message: '请让电脑所有者先登录' },
        ],
      }),
    )
    renderSection({ myUserId: 1, ownerUserId: 2 })
    const sheet = await openSheet()
    fireEvent.click(within(sheet).getByRole('button', { name: '配置 Gitea 身份' }))

    expect(await within(sheet).findByText(/请让电脑所有者先登录/)).toBeInTheDocument()
    expect(within(sheet).queryByRole('button', { name: '去 Gitea' })).not.toBeInTheDocument()
  })

  it('服务端配置类 error：超管去 Git 配置、非超管提示联系管理员', async () => {
    const codes = [
      { code: 'gitea_config_incomplete', message: 'Git 配置不完整：缺「服务令牌」' },
      { code: 'gitea_service_token_invalid', message: '服务令牌权限不足，需要管理员令牌' },
    ]
    for (const item of codes) {
      mocks.giteaStatus.mockResolvedValue(statusValue())
      mocks.giteaConfigure.mockResolvedValue(
        statusValue({
          messages: [{ level: 'error', code: item.code, message: item.message }],
        }),
      )

      const first = renderSection({ isSuperAdmin: true })
      let sheet = await openSheet()
      fireEvent.click(within(sheet).getByRole('button', { name: '配置 Gitea 身份' }))
      expect(await within(sheet).findByRole('button', { name: '去 Git 配置' })).toBeInTheDocument()
      first.unmount()

      const second = renderSection({ isSuperAdmin: false })
      sheet = await openSheet()
      fireEvent.click(within(sheet).getByRole('button', { name: '配置 Gitea 身份' }))
      expect(await within(sheet).findByText('Gitea 尚未配置，请联系管理员')).toBeInTheDocument()
      second.unmount()
    }
  })

  it('未清干净：失败态 + 重试清除', async () => {
    mocks.giteaStatus.mockResolvedValue(readyValue())
    mocks.giteaClear.mockResolvedValue(
      statusValue({
        messages: [
          {
            level: 'error',
            code: 'gitea_device_not_cleared',
            message: '本机凭据未完全清除：tea 登录 beecodeai-xxx 未删除',
          },
        ],
      }),
    )
    renderSection()
    const sheet = await openSheet()
    fireEvent.click(within(sheet).getByRole('button', { name: '清除 Gitea 身份' }))
    fireEvent.click(within(sheet).getByRole('button', { name: '清除 Gitea 身份' }))

    expect(await within(sheet).findByText(/本机凭据未完全清除/)).toBeInTheDocument()
    expect(within(sheet).getByText(/清除失败/)).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: '重试清除' })).toBeInTheDocument()
  })

  it('瞬时 error：重试配置', async () => {
    mocks.giteaStatus.mockResolvedValue(statusValue())
    mocks.giteaConfigure.mockResolvedValue(
      statusValue({
        messages: [{ level: 'error', code: 'gitea_unreachable', message: '无法连接 Gitea' }],
      }),
    )
    renderSection()
    const sheet = await openSheet()
    fireEvent.click(within(sheet).getByRole('button', { name: '配置 Gitea 身份' }))
    expect(await within(sheet).findByRole('button', { name: '重试配置' })).toBeInTheDocument()
  })

  it('重新配置失败但设备仍可用：保留详情、清除入口与「原有配置仍可用」', async () => {
    mocks.giteaStatus.mockResolvedValue(readyValue())
    mocks.giteaConfigure.mockResolvedValue(
      readyValue({
        messages: [
          { level: 'error', code: 'gitea_token_create_failed', message: '创建 Gitea 令牌失败' },
        ],
      }),
    )
    renderSection()
    const sheet = await openSheet()
    fireEvent.click(within(sheet).getByRole('button', { name: '重新配置' }))

    expect(await within(sheet).findByText('创建 Gitea 令牌失败')).toBeInTheDocument()
    expect(within(sheet).getByText(/重新配置失败/)).toBeInTheDocument()
    expect(within(sheet).getByText('原有配置仍可用。')).toBeInTheDocument()
    expect(within(sheet).getByText('acceptance-admin-1')).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: '重试配置' })).toBeInTheDocument()
    expect(within(sheet).getByRole('button', { name: '清除 Gitea 身份' })).toBeInTheDocument()
  })

  it('读取失败：卡片读取失败，Sheet 内重试重读', async () => {
    mocks.giteaStatus
      .mockRejectedValueOnce(new SdkError('电脑离线', 503, 'ComputerOffline'))
      .mockResolvedValue(statusValue())
    renderSection()

    const card = await screen.findByRole('button', { name: 'Gitea 身份' })
    await waitFor(() => expect(card).toHaveTextContent('读取失败'))
    fireEvent.click(card)
    const sheet = await screen.findByRole('dialog')
    expect(within(sheet).getByText('电脑离线（错误码：ComputerOffline）')).toBeInTheDocument()
    fireEvent.click(within(sheet).getByRole('button', { name: '重试' }))
    expect(await within(sheet).findByText('尚未配置')).toBeInTheDocument()
  })
})

describe('GiteaSection 清除', () => {
  it('二次确认在同一 Sheet 内，取消不触发清除', async () => {
    mocks.giteaStatus.mockResolvedValue(readyValue())
    renderSection()
    const sheet = await openSheet()
    fireEvent.click(within(sheet).getByRole('button', { name: '清除 Gitea 身份' }))

    expect(within(sheet).getByText(/会删除所有以/)).toBeInTheDocument()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    fireEvent.click(within(sheet).getByRole('button', { name: '取消' }))
    expect(within(sheet).getByRole('button', { name: '重新配置' })).toBeInTheDocument()
    expect(mocks.giteaClear).not.toHaveBeenCalled()
  })

  it('清除成功：转未配置态并 toast', async () => {
    mocks.giteaStatus.mockResolvedValue(readyValue())
    mocks.giteaClear.mockResolvedValue(statusValue())
    renderSection()
    const sheet = await openSheet()
    fireEvent.click(within(sheet).getByRole('button', { name: '清除 Gitea 身份' }))
    fireEvent.click(within(sheet).getByRole('button', { name: '清除 Gitea 身份' }))

    await waitFor(() => expect(mocks.giteaClear).toHaveBeenCalledWith({ computerId: 1 }))
    expect(await within(sheet).findByText('尚未配置')).toBeInTheDocument()
    expect(mocks.toastSuccess).toHaveBeenCalledWith('Gitea 身份已清除')
  })

  it('令牌未撤销 warning 在未配置态可见', async () => {
    mocks.giteaStatus.mockResolvedValue(readyValue())
    mocks.giteaClear.mockResolvedValue(
      statusValue({
        messages: [
          {
            level: 'warning',
            code: 'gitea_token_not_revoked',
            message: '本机已清除，但 Gitea 远端令牌未撤销',
          },
        ],
      }),
    )
    renderSection()
    const sheet = await openSheet()
    fireEvent.click(within(sheet).getByRole('button', { name: '清除 Gitea 身份' }))
    fireEvent.click(within(sheet).getByRole('button', { name: '清除 Gitea 身份' }))

    expect(
      await within(sheet).findByText(/本机已清除，但 Gitea 远端令牌未撤销/),
    ).toBeInTheDocument()
  })
})
