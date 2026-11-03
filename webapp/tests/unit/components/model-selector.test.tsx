import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ModelSelectField } from '@/components/model-selector'
import { getClient } from '@/services/agent-client'
import { openLinkInBrowser } from '@/utils/open-link'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))
vi.mock('@/utils/open-link', () => ({ openLinkInBrowser: vi.fn() }))

const mockGetClient = vi.mocked(getClient)
const mockOpenLinkInBrowser = vi.mocked(openLinkInBrowser)
const drawerExitStyleId = 'model-selector-test-drawer-exit'
const drawerExitAnimationName = 'model-selector-drawer-exit'
const closingDrawerSelector =
  '[data-state="closed"][data-vaul-drawer], [data-state="closed"][data-vaul-overlay]'
let drawerComputedStyleSpy: { mockRestore(): void } | null = null

function installDrawerExitAnimation() {
  const style = document.createElement('style')
  style.id = drawerExitStyleId
  style.textContent = `
    ${closingDrawerSelector} {
      animation-name: ${drawerExitAnimationName} !important;
      animation-duration: 1s !important;
    }
  `
  document.head.append(style)

  const nativeGetComputedStyle = globalThis.getComputedStyle.bind(globalThis)
  drawerComputedStyleSpy = vi
    .spyOn(globalThis, 'getComputedStyle')
    .mockImplementation((element) => {
      const styles = nativeGetComputedStyle(element)
      if (
        !(element instanceof HTMLElement) ||
        !element.matches('[data-vaul-drawer], [data-vaul-overlay]')
      ) {
        return styles
      }

      // Browser CSSStyleDeclaration values are live; JSDOM snapshots them when Radix stores the node.
      return new Proxy(styles, {
        get(target, property, receiver) {
          if (property === 'animationName') {
            return nativeGetComputedStyle(element).animationName || 'none'
          }
          return Reflect.get(target, property, receiver)
        },
      })
    })
}

function finishDrawerExitAnimation() {
  const closingNodes = document.querySelectorAll<HTMLElement>(closingDrawerSelector)

  for (const node of closingNodes) {
    const animationName = getComputedStyle(node).animationName.split(',')[0]?.trim()
    if (!animationName) continue

    const event = new Event('animationend', { bubbles: true })
    Object.defineProperty(event, 'animationName', { value: animationName })
    fireEvent(node, event)
  }
}

const builtinModels = {
  supported: true,
  loggedIn: true,
  account: null,
  items: [
    {
      value: 'hy4-preview',
      displayName: 'CodeBuddy Auto',
      description: '自动选择模型',
    },
    { value: 'glm-5.3', displayName: 'glm-5.3', description: '' },
  ],
  emptyMessage: '',
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetClient.mockReturnValue({
    codebuddy: {
      authStart: vi.fn().mockResolvedValue({
        attemptId: '11111111-1111-4111-8111-111111111111',
        authUrl: 'https://auth.example.test/login',
        expiresAt: Date.now() + 300_000,
      }),
      authStatus: vi.fn().mockResolvedValue({ status: 'pending' }),
      authCancel: vi.fn().mockResolvedValue({ cancelled: true }),
    },
  } as never)
})

afterEach(() => {
  drawerComputedStyleSpy?.mockRestore()
  drawerComputedStyleSpy = null
  document.getElementById(drawerExitStyleId)?.remove()
})

it('shows the official model name with its concrete model ID and no synthetic default', () => {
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
        builtinModels={builtinModels}
        runtimeType="codebuddy"
        computerId={1}
      />
    </MemoryRouter>,
  )

  expect(screen.getByText('CodeBuddy Auto · hy4-preview')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /CodeBuddy Auto/ }))
  expect(screen.getByText('hy4-preview · 自动选择模型')).toBeInTheDocument()
  expect(screen.getByText('glm-5.3')).toBeInTheDocument()
  expect(screen.queryByText('默认模型')).not.toBeInTheDocument()
})

it('refreshes builtin models every time the model drawer is reopened', async () => {
  const refresh = vi.fn().mockResolvedValue(undefined)
  installDrawerExitAnimation()
  render(
    <MemoryRouter>
      <ModelSelectField
        value={{
          type: 'provider',
          providerId: null,
          modelId: null,
          builtinModel: '',
        }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={builtinModels}
        runtimeType="codebuddy"
        computerId={1}
        onBuiltinModelsRefresh={refresh}
      />
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  fireEvent.click(screen.getByRole('button', { name: '内置模型' }))
  fireEvent.click(screen.getByRole('button', { name: 'glm-5.3' }))

  const closingNodes = document.querySelectorAll<HTMLElement>(closingDrawerSelector)
  expect(closingNodes).toHaveLength(2)
  for (const node of closingNodes) {
    expect(getComputedStyle(node).animationName).toBe(drawerExitAnimationName)
  }

  // JSDOM does not run CSS animations, so complete the browser's real exit lifecycle.
  await waitFor(() => {
    finishDrawerExitAnimation()
    expect(document.querySelector('[role="dialog"]')).not.toBeInTheDocument()
  })
  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))

  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2))
})

it('offers only domestic and international CodeBuddy login and opens the official URL', async () => {
  render(
    <MemoryRouter>
      <ModelSelectField
        value={{
          type: 'provider',
          providerId: null,
          modelId: null,
          builtinModel: '',
        }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={builtinModels}
        runtimeType="codebuddy"
        computerId={8}
      />
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  fireEvent.click(screen.getByRole('button', { name: '内置模型' }))
  fireEvent.click(screen.getByRole('button', { name: /登录\/切换 CodeBuddy/ }))

  expect(screen.getByText('国内站')).toBeInTheDocument()
  expect(screen.getByText('国际站')).toBeInTheDocument()
  expect(screen.queryByText(/企业|iOA|自托管/)).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: /国内站/ }))
  await waitFor(() =>
    expect(mockOpenLinkInBrowser).toHaveBeenCalledWith('https://auth.example.test/login'),
  )
  expect(mockGetClient()?.codebuddy.authStart).toHaveBeenCalledWith({
    computerId: 8,
    attemptId: expect.any(String),
    environment: 'internal',
  })
})

it('cancels a pending login start when the drawer closes and ignores its late URL', async () => {
  let resolveStart!: (value: { attemptId: string; authUrl: string; expiresAt: number }) => void
  const authStart = vi.fn(
    () =>
      new Promise<{
        attemptId: string
        authUrl: string
        expiresAt: number
      }>((resolve) => {
        resolveStart = resolve
      }),
  )
  const authCancel = vi.fn().mockResolvedValue({ cancelled: true })
  mockGetClient.mockReturnValue({
    codebuddy: {
      authStart,
      authStatus: vi.fn(),
      authCancel,
    },
  } as never)

  render(
    <MemoryRouter>
      <ModelSelectField
        value={{
          type: 'provider',
          providerId: null,
          modelId: null,
          builtinModel: '',
        }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={builtinModels}
        runtimeType="codebuddy"
        computerId={8}
      />
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  fireEvent.click(screen.getByRole('button', { name: '内置模型' }))
  fireEvent.click(screen.getByRole('button', { name: /登录\/切换 CodeBuddy/ }))
  fireEvent.click(screen.getByRole('button', { name: /国内站/ }))
  await waitFor(() => expect(authStart).toHaveBeenCalledTimes(1))
  const attemptId = authStart.mock.calls[0]?.[0].attemptId

  fireEvent.keyDown(document, { key: 'Escape' })
  await waitFor(() => expect(authCancel).toHaveBeenCalledWith({ computerId: 8, attemptId }))

  await act(async () => {
    resolveStart({
      attemptId,
      authUrl: 'https://auth.example.test/late',
      expiresAt: Date.now() + 300_000,
    })
    await Promise.resolve()
  })
  expect(mockOpenLinkInBrowser).not.toHaveBeenCalled()
  expect(mockGetClient()?.codebuddy.authStatus).not.toHaveBeenCalled()
})

it('cancels the daemon attempt when starting login fails before a URL is returned', async () => {
  const authStart = vi.fn().mockRejectedValue(new Error('请求超时'))
  const authCancel = vi.fn().mockResolvedValue({ cancelled: true })
  mockGetClient.mockReturnValue({
    codebuddy: {
      authStart,
      authStatus: vi.fn(),
      authCancel,
    },
  } as never)

  render(
    <MemoryRouter>
      <ModelSelectField
        value={{ type: 'provider', providerId: null, modelId: null, builtinModel: '' }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={builtinModels}
        runtimeType="codebuddy"
        computerId={8}
      />
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  fireEvent.click(screen.getByRole('button', { name: '内置模型' }))
  fireEvent.click(screen.getByRole('button', { name: /登录\/切换 CodeBuddy/ }))
  fireEvent.click(screen.getByRole('button', { name: /国内站/ }))

  await waitFor(() => expect(screen.getByText('请求超时')).toBeInTheDocument())
  const attemptId = authStart.mock.calls[0]?.[0].attemptId
  expect(authCancel).toHaveBeenCalledWith({ computerId: 8, attemptId })
})

it('does not show the CodeBuddy login action for another Runtime', () => {
  render(
    <MemoryRouter>
      <ModelSelectField
        value={{
          type: 'provider',
          providerId: null,
          modelId: null,
          builtinModel: '',
        }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={builtinModels}
        runtimeType="claude"
        computerId={1}
      />
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  fireEvent.click(screen.getByRole('button', { name: '内置模型' }))
  expect(screen.queryByText('登录/切换 CodeBuddy')).not.toBeInTheDocument()
})

it('lists only concrete self-configured models on one Provider-first line', () => {
  const onChange = vi.fn()
  render(
    <MemoryRouter>
      <ModelSelectField
        value={{
          type: 'provider',
          providerId: null,
          modelId: null,
          builtinModel: '',
        }}
        onChange={onChange}
        providers={[
          {
            id: 7,
            name: 'example',
            modelApis: ['openai.chat'],
            models: [{ id: 'gpt-5.6-terra' }],
            order: null,
            createdAt: 1,
            updatedAt: 1,
          },
        ]}
        builtinModels={null}
      />
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  fireEvent.click(screen.getByRole('button', { name: /example · gpt-5.6-terra/ }))

  expect(onChange).toHaveBeenCalledWith({
    type: 'provider',
    providerId: 7,
    modelId: 'gpt-5.6-terra',
    builtinModel: '',
  })
  expect(screen.queryByText('默认', { exact: true })).not.toBeInTheDocument()
})

it('still loading: shows a loading label and never claims the config is broken', () => {
  render(
    <MemoryRouter>
      <ModelSelectField
        value={{ type: 'provider', providerId: 99, modelId: 'pending-model', builtinModel: '' }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={null}
        loading
      />
    </MemoryRouter>,
  )

  expect(screen.getByText('加载中...')).toBeInTheDocument()
  expect(screen.queryByText(/自配模型配置不可用/)).not.toBeInTheDocument()
})

it('builtin drawer says loading instead of "no builtin models" while refreshing', async () => {
  const value = { type: 'builtin' as const, providerId: null, modelId: null, builtinModel: '' }
  const builtinModels = {
    supported: true,
    loggedIn: false,
    account: null,
    items: [],
    emptyMessage: '',
  }
  const { rerender } = render(
    <MemoryRouter>
      <ModelSelectField
        value={value}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={builtinModels}
      />
    </MemoryRouter>,
  )

  fireEvent.click(screen.getByRole('button', { name: '选择模型' }))
  expect(await screen.findByText('暂无可用的内置模型')).toBeInTheDocument()

  // 刷新中（loading 时按钮本身不可点，但抽屉可能已经开着）
  rerender(
    <MemoryRouter>
      <ModelSelectField
        value={value}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={builtinModels}
        loading
      />
    </MemoryRouter>,
  )

  expect(await screen.findByText('正在加载…')).toBeInTheDocument()
  expect(screen.queryByText('暂无可用的内置模型')).not.toBeInTheDocument()
})

it('keeps a broken Provider reference visible instead of falling back', () => {
  render(
    <MemoryRouter>
      <ModelSelectField
        value={{
          type: 'provider',
          providerId: 99,
          modelId: 'missing-model',
          builtinModel: '',
        }}
        onChange={vi.fn()}
        providers={[]}
        builtinModels={null}
      />
    </MemoryRouter>,
  )

  expect(screen.getByText('自配模型配置不可用（请重新选择） · missing-model')).toBeInTheDocument()
})
