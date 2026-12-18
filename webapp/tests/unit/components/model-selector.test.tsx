import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelSelectField } from '@/components/model-selector'
import type { BuiltinModels, BuiltinModelsStatus } from '@/lib/schemas/runtime-api'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))
vi.mock('@/utils/open-link', () => ({ openLinkInBrowser: vi.fn() }))

const baseModels: BuiltinModels = {
  supported: true,
  loggedIn: true,
  status: 'ok',
  account: null,
  items: [
    { value: '', displayName: '默认模型', description: '跟随 CodeBuddy 账号的默认模型' },
    { value: 'hy4-preview', displayName: 'Hy4 preview', description: '' },
  ],
  emptyMessage: '',
}

const MESSAGES: Record<BuiltinModelsStatus, string> = {
  ok: '',
  'logged-out': '登录后可使用 CodeBuddy 内置模型',
  'not-installed': 'CodeBuddy 未安装或无法启动',
  'read-failed': '读取 CodeBuddy 模型列表失败，请重试',
  empty: 'CodeBuddy 当前没有返回可用模型',
}

function models(
  status: BuiltinModelsStatus,
  overrides: Partial<BuiltinModels> = {},
): BuiltinModels {
  return { ...baseModels, status, items: [], emptyMessage: MESSAGES[status], ...overrides }
}

function emptyState(
  status: BuiltinModelsStatus,
  options: { onLogin?: () => void; onRetry?: () => void } = {},
) {
  return (
    <MemoryRouter>
      <ModelSelectField
        value={{ type: 'builtin', providerId: null, modelId: null, builtinModel: '' }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={models(status)}
        builtinEmptyAction={
          options.onLogin ? { label: '登录 CodeBuddy', onClick: options.onLogin } : undefined
        }
        onRetry={options.onRetry}
      />
    </MemoryRouter>
  )
}

function openDrawer(name: string | RegExp = '选择模型') {
  fireEvent.click(screen.getByRole('button', { name }))
  return screen.getByRole('dialog')
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('ModelSelectField — 内置模型空态按 status 分动作', () => {
  it('logged-out：给登录按钮，点击回调 onLogin', () => {
    const onLogin = vi.fn()
    render(emptyState('logged-out', { onLogin }))
    const drawer = openDrawer()

    expect(within(drawer).getByText('登录后可使用 CodeBuddy 内置模型')).toBeInTheDocument()
    fireEvent.click(within(drawer).getByRole('button', { name: '登录 CodeBuddy' }))
    expect(onLogin).toHaveBeenCalledTimes(1)
  })

  it('not-installed：只给文案，既没有登录按钮也没有重试', () => {
    render(emptyState('not-installed', { onLogin: vi.fn(), onRetry: vi.fn() }))
    const drawer = openDrawer()

    expect(within(drawer).getByText('CodeBuddy 未安装或无法启动')).toBeInTheDocument()
    expect(within(drawer).queryByRole('button', { name: '登录 CodeBuddy' })).toBeNull()
    expect(within(drawer).queryByRole('button', { name: '重试' })).toBeNull()
  })

  it('read-failed：给重试，点它重新拉取；不给登录按钮', () => {
    const onRetry = vi.fn()
    render(emptyState('read-failed', { onLogin: vi.fn(), onRetry }))
    const drawer = openDrawer()

    expect(within(drawer).queryByRole('button', { name: '登录 CodeBuddy' })).toBeNull()
    fireEvent.click(within(drawer).getByRole('button', { name: '重试' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('empty：给重试，不给登录按钮', () => {
    const onRetry = vi.fn()
    render(emptyState('empty', { onLogin: vi.fn(), onRetry }))
    const drawer = openDrawer()

    expect(within(drawer).queryByRole('button', { name: '登录 CodeBuddy' })).toBeNull()
    fireEvent.click(within(drawer).getByRole('button', { name: '重试' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('老 daemon 没有 status 时按 loggedIn 兜底：未登录给登录按钮', () => {
    render(
      <MemoryRouter>
        <ModelSelectField
          value={{ type: 'builtin', providerId: null, modelId: null, builtinModel: '' }}
          onChange={vi.fn()}
          providers={[]}
          builtinModels={{ ...baseModels, status: undefined, loggedIn: false, items: [] }}
          builtinEmptyAction={{ label: '登录 CodeBuddy', onClick: vi.fn() }}
        />
      </MemoryRouter>,
    )
    const drawer = openDrawer()

    expect(within(drawer).getByRole('button', { name: '登录 CodeBuddy' })).toBeInTheDocument()
  })

  it('runtimeLabel 定制未登录兜底文案：Google Antigravity', () => {
    render(
      <MemoryRouter>
        <ModelSelectField
          value={{ type: 'builtin', providerId: null, modelId: null, builtinModel: '' }}
          onChange={vi.fn()}
          providers={[]}
          builtinModels={models('logged-out', { emptyMessage: '' })}
          runtimeLabel="Google Antigravity"
          builtinEmptyAction={{ label: '登录 Google Antigravity', onClick: vi.fn() }}
        />
      </MemoryRouter>,
    )
    const drawer = openDrawer()

    expect(within(drawer).getByText('登录后可使用 Google Antigravity 内置模型')).toBeInTheDocument()
    expect(
      within(drawer).getByRole('button', { name: '登录 Google Antigravity' }),
    ).toBeInTheDocument()
  })
})

describe('ModelSelectField — 模型列表', () => {
  it('展示「官方名称 · 具体模型 ID」，默认模型不重复拼接', () => {
    render(
      <MemoryRouter>
        <ModelSelectField
          value={{
            type: 'builtin',
            providerId: null,
            modelId: null,
            builtinModel: 'hy4-preview',
          }}
          onChange={vi.fn()}
          providers={[]}
          builtinModels={baseModels}
        />
      </MemoryRouter>,
    )

    expect(screen.getByText('Hy4 preview · hy4-preview')).toBeInTheDocument()
    const drawer = openDrawer(/Hy4 preview · hy4-preview/)
    expect(within(drawer).getByText('默认模型')).toBeInTheDocument()
    expect(within(drawer).getByText('hy4-preview')).toBeInTheDocument()
  })

  it('已保存 ID 不在列表：显示「已不在可用列表」而不是裸 ID', () => {
    render(
      <MemoryRouter>
        <ModelSelectField
          value={{
            type: 'builtin',
            providerId: null,
            modelId: null,
            builtinModel: 'stale-model',
          }}
          onChange={vi.fn()}
          providers={[]}
          builtinModels={baseModels}
        />
      </MemoryRouter>,
    )

    expect(
      screen.getByText('内置模型已不在可用列表（stale-model）· 请重新选择'),
    ).toBeInTheDocument()
    const drawer = openDrawer(/已不在可用列表/)
    expect(within(drawer).getByText('Hy4 preview')).toBeInTheDocument()
  })

  it('read-failed 且带默认模型：列表内显示错误+重试，同时默认模型仍可选', () => {
    const onRetry = vi.fn()
    const failedModels: BuiltinModels = {
      ...baseModels,
      status: 'read-failed',
      items: [baseModels.items[0]!],
      emptyMessage: '读取 Google Antigravity 模型列表失败：连接超时',
    }
    render(
      <MemoryRouter>
        <ModelSelectField
          value={{ type: 'builtin', providerId: null, modelId: null, builtinModel: '' }}
          onChange={vi.fn()}
          providers={[]}
          builtinModels={failedModels}
          onRetry={onRetry}
        />
      </MemoryRouter>,
    )
    fireEvent.click(screen.getByRole('button', { name: /内置.*默认模型/ }))
    const drawer = screen.getByRole('dialog')
    expect(
      within(drawer).getByText('读取 Google Antigravity 模型列表失败：连接超时'),
    ).toBeInTheDocument()
    expect(within(drawer).getByText('默认模型')).toBeInTheDocument()
    fireEvent.click(within(drawer).getByRole('button', { name: '重试' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('read-failed 时显示已保存模型原值，不提示已不在可用列表', () => {
    const failedModels: BuiltinModels = {
      ...baseModels,
      status: 'read-failed',
      items: [baseModels.items[0]!],
      emptyMessage: '读取 Google Antigravity 模型列表失败：连接超时',
    }
    render(
      <MemoryRouter>
        <ModelSelectField
          value={{
            type: 'builtin',
            providerId: null,
            modelId: null,
            builtinModel: 'gemini-4-carbon',
          }}
          onChange={vi.fn()}
          providers={[]}
          builtinModels={failedModels}
        />
      </MemoryRouter>,
    )
    expect(screen.getByText('gemini-4-carbon')).toBeInTheDocument()
    expect(screen.queryByText(/已不在可用列表/)).toBeNull()
  })

  it('openSignal 打开选择器并落在指定 tab', async () => {
    const { rerender } = render(
      <MemoryRouter>
        <ModelSelectField
          value={{ type: 'provider', providerId: null, modelId: null, builtinModel: '' }}
          onChange={vi.fn()}
          providers={[]}
          builtinModels={baseModels}
          openSignal={0}
        />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('dialog')).toBeNull()

    rerender(
      <MemoryRouter>
        <ModelSelectField
          value={{ type: 'provider', providerId: null, modelId: null, builtinModel: '' }}
          onChange={vi.fn()}
          providers={[]}
          builtinModels={baseModels}
          openSignal={1}
        />
      </MemoryRouter>,
    )
    await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument())
  })
})
