import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, expect, it, vi } from 'vitest'

const fetchCollections = vi.fn()
const fetchRepos = vi.fn()
const collection = {
  id: 2,
  name: 'Release repos',
  repoIds: [1],
  order: 0,
  createdAt: 1,
  updatedAt: 1,
}

vi.mock('@/services/collection-store', () => ({
  isVirtualCollectionId: (id: number) => id === -1 || id === -2,
  useCollectionStore: () => ({
    collections: [collection],
    updateCollection: vi.fn(),
    removeCollection: vi.fn(),
    fetchCollections,
    isDefaultCollection: (id: number) => id === 1,
  }),
}))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: () => ({
    repos: [
      {
        id: 1,
        name: 'Repo 1',
        description: null,
      },
    ],
    fetchRepos,
  }),
}))

import { CollectionDetail } from '@/pages/collections/detail'

beforeEach(() => {
  vi.clearAllMocks()
})

it('loads repository choices when opened directly after a page reload', async () => {
  render(
    <MemoryRouter initialEntries={['/collections/2']}>
      <Routes>
        <Route path="/collections/:id" element={<CollectionDetail />} />
      </Routes>
    </MemoryRouter>,
  )

  expect(screen.getByPlaceholderText('清单名称')).toHaveValue('Release repos')
  expect(screen.getByText('Repo 1')).toBeInTheDocument()
  await waitFor(() => expect(fetchCollections).toHaveBeenCalledOnce())
  expect(fetchRepos).toHaveBeenCalledOnce()
})

it('redirects virtual collection ids back to the collections list', () => {
  render(
    <MemoryRouter initialEntries={['/collections/-2']}>
      <Routes>
        <Route path="/collections" element={<div>collections-list-marker</div>} />
        <Route path="/collections/:id" element={<CollectionDetail />} />
      </Routes>
    </MemoryRouter>,
  )

  expect(screen.getByText('collections-list-marker')).toBeInTheDocument()
  expect(screen.queryByPlaceholderText('清单名称')).not.toBeInTheDocument()
})
