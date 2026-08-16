import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, expect, it, vi } from 'vitest'

const fetchRepos = vi.fn()

vi.mock('@/services/collection-store', () => ({
  useCollectionStore: () => ({ addCollection: vi.fn() }),
}))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: () => ({
    repos: [{ id: 1, name: 'Repo 1', description: null }],
    fetchRepos,
  }),
}))

import { CollectionCreate } from '@/pages/collections/create'

beforeEach(() => vi.clearAllMocks())

it('loads repository choices when opened directly after a page reload', () => {
  render(
    <MemoryRouter>
      <CollectionCreate />
    </MemoryRouter>,
  )

  expect(screen.getByPlaceholderText('我的清单')).toBeEnabled()
  expect(screen.getByText('Repo 1 · #1')).toBeInTheDocument()
  expect(fetchRepos).toHaveBeenCalledOnce()
})
