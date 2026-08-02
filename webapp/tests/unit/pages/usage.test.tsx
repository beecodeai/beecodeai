import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

const generate = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ usage: { generate } }),
}))

import { UsagePage } from '@/pages/usage'
import { useUsageStore } from '@/services/usage-store'

afterEach(() => {
  generate.mockReset()
  useUsageStore.getState().reset()
})

describe('UsagePage', () => {
  it('starts the first report automatically and shows a loading state', async () => {
    generate.mockReturnValue(new Promise(() => {}))

    render(
      <MemoryRouter>
        <UsagePage />
      </MemoryRouter>,
    )

    await waitFor(() => expect(generate).toHaveBeenCalledWith(7))
    expect(screen.getByRole('button', { name: '生成中' })).toBeDisabled()
    expect(screen.queryByText('生成本机用量报告')).not.toBeInTheDocument()
  })
})
