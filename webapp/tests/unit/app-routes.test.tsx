import { render, screen } from '@testing-library/react'
import { MemoryRouter, Outlet } from 'react-router'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/pages/layout', () => ({ Layout: () => <Outlet /> }))
vi.mock('@/pages/tabs-layout', () => ({ TabsLayout: () => <h1>Home route</h1> }))
vi.mock('@/pages/agents/memories', () => ({
  AgentMemories: () => <h1>Agent Memory route</h1>,
  RepoMemories: () => <h1>Repo Memory route</h1>,
}))
vi.mock('@/pages/collections/list', () => ({
  CollectionsList: () => <h1>Collection list route</h1>,
}))
vi.mock('@/pages/collections/create', () => ({
  CollectionCreate: () => <h1>Collection create route</h1>,
}))
vi.mock('@/pages/collections/detail', () => ({
  CollectionDetail: () => <h1>Collection detail route</h1>,
}))
vi.mock('@/pages/usage', () => ({ UsagePage: () => <h1>Usage route</h1> }))
vi.mock('@/pages/computers/list', () => ({ ComputersList: () => <h1>Computer list route</h1> }))

import { ProductRoutes } from '@/App'

describe('central product route reachability', () => {
  for (const [path, title] of [
    ['/agents/1/memories', 'Agent Memory route'],
    ['/repos/7/memories', 'Repo Memory route'],
    ['/collections', 'Collection list route'],
    ['/collections/create', 'Collection create route'],
    ['/collections/2', 'Collection detail route'],
    ['/usage', 'Usage route'],
    ['/devices/install', '安装电脑'],
  ]) {
    it(`reaches ${path} instead of the wildcard redirect`, () => {
      render(
        <MemoryRouter initialEntries={[path]}>
          <ProductRoutes />
        </MemoryRouter>,
      )
      expect(screen.getByRole('heading', { name: title })).toBeInTheDocument()
    })
  }
})

describe('default product route', () => {
  it.each(['/', '/unknown/path'])('redirects %s to the product home', async (path) => {
    render(
      <MemoryRouter initialEntries={[path]}>
        <ProductRoutes />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('heading', { name: 'Home route' })).toBeInTheDocument()
  })

  it('keeps the Computer list as an explicit route', () => {
    render(
      <MemoryRouter initialEntries={['/computers']}>
        <ProductRoutes />
      </MemoryRouter>,
    )
    expect(screen.getByRole('heading', { name: 'Computer list route' })).toBeInTheDocument()
  })
})
