import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'

const mocks = vi.hoisted(() => ({ fetchRepos: vi.fn(), addCollection: vi.fn() }))

vi.mock('@/services/collection-store', () => ({
  useCollectionStore: () => ({ addCollection: mocks.addCollection }),
}))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: () => ({
    repos: [{ id: 1, name: 'Repo 1', description: null }],
    fetchRepos: mocks.fetchRepos,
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
  expect(screen.getByText('Repo 1')).toBeInTheDocument()
  expect(mocks.fetchRepos).toHaveBeenCalledOnce()
})

it('maps a duplicate name error to a readable Chinese message', async () => {
  mocks.addCollection.mockRejectedValueOnce(
    new SdkError('Object already exists', 409, 'ObjectAlreadyExists'),
  )
  render(
    <MemoryRouter>
      <CollectionCreate />
    </MemoryRouter>,
  )

  fireEvent.change(screen.getByPlaceholderText('我的清单'), { target: { value: '同名清单' } })
  fireEvent.click(screen.getByRole('button', { name: '创建' }))

  expect(
    await screen.findByText('已存在同名的清单，换一个名称再试（错误码：ObjectAlreadyExists）'),
  ).toBeInTheDocument()
  expect(screen.queryByText('Object already exists')).not.toBeInTheDocument()
})
