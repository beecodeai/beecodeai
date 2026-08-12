import { render, screen } from '@testing-library/react'
import { MemoryRouter, Outlet } from 'react-router'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/pages/layout', () => ({ Layout: () => <Outlet /> }))
vi.mock('@/pages/tabs-layout', () => ({ TabsLayout: () => <div /> }))
vi.mock('@/pages/agents/memories', () => ({ AgentMemories: () => <h1>Memory route</h1> }))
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

import { ProductRoutes } from '@/App'

describe('central product route reachability', () => {
  for (const [path, title] of [
    ['/agents/a-1/memories', 'Memory route'],
    ['/collections', 'Collection list route'],
    ['/collections/create', 'Collection create route'],
    ['/collections/2', 'Collection detail route'],
    ['/usage', 'Usage route'],
    ['/devices/install', '安装电脑'],
    ['/devices/setup', '安装电脑'],
    ['/devices/network', '安装电脑'],
    ['/devices/system-info', '安装电脑'],
    ['/devices/security', '安装电脑'],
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
