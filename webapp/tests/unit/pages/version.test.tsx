import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  health: vi.fn(),
  initClient: vi.fn(),
  clientAvailable: true,
  storedServerUrl: null as string | null,
  buildId: '20260816051456-6a335a4155d9' as string | undefined,
}))
const { health, initClient } = mocks
vi.mock('@/lib/build-id', () => ({
  get buildId() {
    return mocks.buildId
  },
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => (mocks.clientAvailable ? { server: { health } } : null),
  initClient: (url: string) => {
    initClient(url)
    mocks.clientAvailable = true
  },
}))
vi.mock('@/services/server-url', () => ({
  getServerUrl: () => mocks.storedServerUrl,
}))

import { VersionPage } from '@/pages/version'

describe('Version page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.clientAvailable = true
    mocks.storedServerUrl = null
    mocks.buildId = '20260816051456-6a335a4155d9'
    health.mockResolvedValue({
      service: 'beecodeai-server',
      ready: true,
      buildId: '20260816051456-6a335a4155d9',
    })
  })

  it('shows the local and connected Server build identities', async () => {
    render(
      <MemoryRouter>
        <VersionPage />
      </MemoryRouter>,
    )

    expect(screen.getByText('Web/APP')).toBeInTheDocument()
    await waitFor(() => expect(screen.getAllByText('20260816051456-6a335a4155d9')).toHaveLength(2))
    expect(health).toHaveBeenCalledTimes(1)
  })

  it('keeps the local build visible and marks Server unavailable after failure', async () => {
    health.mockRejectedValue(new Error('offline'))
    render(
      <MemoryRouter>
        <VersionPage />
      </MemoryRouter>,
    )

    expect(screen.getByText('20260816051456-6a335a4155d9')).toBeInTheDocument()
    expect(await screen.findByText('不可用')).toBeInTheDocument()
  })

  it('loads Server build information on a direct version-page visit with a saved URL', async () => {
    mocks.clientAvailable = false
    mocks.storedServerUrl = 'http://server.test'
    render(
      <MemoryRouter>
        <VersionPage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(initClient).toHaveBeenCalledWith('http://server.test'))
    await waitFor(() => expect(screen.getAllByText('20260816051456-6a335a4155d9')).toHaveLength(2))
  })

  it('always shows a local development build without requiring Server health', async () => {
    mocks.buildId = undefined
    mocks.clientAvailable = false
    render(
      <MemoryRouter>
        <VersionPage />
      </MemoryRouter>,
    )

    expect(screen.getByText('Web/APP')).toBeInTheDocument()
    expect(screen.getByText('开发构建')).toBeInTheDocument()
    expect(await screen.findByText('不可用')).toBeInTheDocument()
    expect(health).not.toHaveBeenCalled()
  })

  it('distinguishes a development Server from an unavailable Server', async () => {
    health.mockResolvedValue({ service: 'beecodeai-server', ready: true })
    render(
      <MemoryRouter>
        <VersionPage />
      </MemoryRouter>,
    )
    expect(await screen.findByText('开发构建')).toBeInTheDocument()
  })
})
