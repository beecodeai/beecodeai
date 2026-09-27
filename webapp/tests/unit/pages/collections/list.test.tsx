import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, expect, it, vi } from 'vitest'

type CollectionFixture = {
  id: number
  name: string
  repoIds: number[]
  order: number
  createdAt: number
  updatedAt: number
}

const state = vi.hoisted(() => ({ collections: [] as CollectionFixture[] }))

vi.mock('@/services/collection-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/collection-store')>()
  return {
    ...actual,
    useCollectionStore: () => ({
      collections: state.collections,
      loading: false,
      error: null,
      fetchCollections: vi.fn(),
      isDefaultCollection: (id: number) => id === actual.DEFAULT_COLLECTION_ID,
      getCollectionTaskCount: () => 0,
    }),
  }
})

vi.mock('@/services/task-store', () => ({
  useTaskStore: (selector: (state: { taskById: Record<string, unknown> }) => unknown) =>
    selector({ taskById: {} }),
}))

import { CollectionsList } from '@/pages/collections/list'

const virtualMine: CollectionFixture = {
  id: -2,
  name: '我的任务',
  repoIds: [],
  order: -1,
  createdAt: 0,
  updatedAt: 0,
}
const virtualDefault: CollectionFixture = {
  id: -1,
  name: '全部任务',
  repoIds: [],
  order: 0,
  createdAt: 0,
  updatedAt: 0,
}
const realCollection: CollectionFixture = {
  id: 5,
  name: '发布清单',
  repoIds: [1, 2],
  order: 1,
  createdAt: 0,
  updatedAt: 0,
}

beforeEach(() => {
  state.collections = []
})

it('does not render virtual collections as custom lists and shows the empty state', () => {
  state.collections = [virtualMine, virtualDefault]
  render(
    <MemoryRouter>
      <CollectionsList />
    </MemoryRouter>,
  )

  expect(screen.getByText('全部任务')).toBeInTheDocument()
  expect(screen.queryByText('我的任务')).not.toBeInTheDocument()
  expect(screen.queryByLabelText('打开清单 我的任务')).not.toBeInTheDocument()
  expect(screen.getByText('还没有自定义清单，点击右上角创建')).toBeInTheDocument()
})

it('renders real custom collections and hides the empty state', () => {
  state.collections = [virtualMine, virtualDefault, realCollection]
  render(
    <MemoryRouter>
      <CollectionsList />
    </MemoryRouter>,
  )

  expect(screen.getByLabelText('打开清单 发布清单')).toBeInTheDocument()
  expect(screen.queryByText('我的任务')).not.toBeInTheDocument()
  expect(screen.queryByText('还没有自定义清单，点击右上角创建')).not.toBeInTheDocument()
})
