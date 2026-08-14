import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Models } from '@/pages/models'
import { ProviderCreate } from '@/pages/providers/create'
import { ProviderEdit } from '@/pages/providers/edit'
import { useProviderStore } from '@/services/provider-store'

vi.mock('@/services/agent-client', () => ({
  getClient: () => null,
  onStatus: (listener: (status: string) => void) => {
    listener('connected')
    return () => {}
  },
}))

const summary = {
  id: 'provider-summary',
  order: 11,
  createdAt: 1,
  updatedAt: 2,
}
const detail = { ...summary, env: {} }

function setProviderState(getProviderDetail = vi.fn().mockResolvedValue(detail)) {
  const fetchProviders = vi.fn().mockResolvedValue(undefined)
  useProviderStore.setState({
    providers: [summary],
    loading: false,
    error: null,
    fetchProviders,
    getProviderDetail,
  } as never)
  return { fetchProviders, getProviderDetail }
}

describe('Provider summary/detail boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders a list summary that has no env field', async () => {
    setProviderState()

    render(
      <MemoryRouter initialEntries={['/models']}>
        <Models />
      </MemoryRouter>,
    )

    expect(await screen.findByText('provider-summary')).toBeInTheDocument()
    expect(screen.getByText('打开详情配置')).toBeInTheDocument()
  })

  it('loads exactly the selected Provider detail when editing', async () => {
    const { getProviderDetail } = setProviderState()

    render(
      <MemoryRouter initialEntries={['/models/provider-summary/edit']}>
        <Routes>
          <Route path="/models/:id/edit" element={<ProviderEdit />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(getProviderDetail).toHaveBeenCalledTimes(1))
    expect(getProviderDetail).toHaveBeenCalledWith('provider-summary')
    expect(await screen.findByDisplayValue('11')).toBeInTheDocument()
  })

  it('loads exactly the source Provider detail when copying', async () => {
    const { getProviderDetail } = setProviderState()

    render(
      <MemoryRouter initialEntries={['/models/create?from=provider-summary']}>
        <Routes>
          <Route path="/models/create" element={<ProviderCreate />} />
        </Routes>
      </MemoryRouter>,
    )

    await waitFor(() => expect(getProviderDetail).toHaveBeenCalledTimes(1))
    expect(getProviderDetail).toHaveBeenCalledWith('provider-summary')
    expect(await screen.findByDisplayValue('11')).toBeInTheDocument()
  })
})
