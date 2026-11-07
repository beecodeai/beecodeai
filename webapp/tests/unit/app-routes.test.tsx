import { render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ appStatus: 'ready' as 'setup' | 'loading' | 'error' | 'ready' }))

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({
    status: mocks.appStatus,
    error: mocks.appStatus === 'error' ? 'offline' : null,
    retry: vi.fn(),
    handleSetupComplete: vi.fn(),
  }),
}))
vi.mock('@/pages/tabs-layout', async () => {
  const { Outlet } = await import('react-router')
  return {
    TabsLayout: ({ children }: { children?: ReactNode }) => (
      <>
        <h1>Home route</h1>
        {children ?? <Outlet />}
      </>
    ),
  }
})
vi.mock('@/pages/about', () => ({ AboutPage: () => <h1>About route</h1> }))
vi.mock('@/pages/setup', () => ({ SetupScreen: () => <h1>Setup route</h1> }))
vi.mock('@/components/loading-screen', () => ({ LoadingScreen: () => <h1>Loading route</h1> }))
vi.mock('@/components/error-screen', () => ({ ErrorScreen: () => <h1>Error route</h1> }))
vi.mock('@/pages/memories/list', () => ({
  TeamMemories: () => <h1>Team memories route</h1>,
  UserMemories: () => <h1>User memories route</h1>,
}))
vi.mock('@/pages/memories/detail', () => ({
  MemoryDetailPage: () => <h1>Memory detail route</h1>,
}))
vi.mock('@/pages/teams/list', () => ({
  TeamsList: () => <h1>Team list route</h1>,
}))
vi.mock('@/pages/teams/form', () => ({
  TeamForm: () => <h1>Team form route</h1>,
}))
vi.mock('@/pages/teams/detail', () => ({
  TeamDetail: () => <h1>Team detail route</h1>,
}))
vi.mock('@/pages/teams/members', () => ({
  TeamMembers: () => <h1>Team members route</h1>,
}))
vi.mock('@/pages/admin', () => ({ AdminPage: () => <h1>Admin route</h1> }))
vi.mock('@/pages/account-detail', () => ({
  AccountDetail: () => <h1>Account detail route</h1>,
}))
vi.mock('@/pages/diagnostic-log', () => ({
  DiagnosticLogPage: () => <h1>Diagnostic log route</h1>,
}))
vi.mock('@/pages/performance', () => ({ PerformancePage: () => <h1>Performance route</h1> }))
vi.mock('@/pages/performance/model-detail', () => ({
  PerformanceModelDetail: () => <h1>Performance model detail route</h1>,
}))
vi.mock('@/pages/computers/list', () => ({ ComputersList: () => <h1>Computer list route</h1> }))
vi.mock('@/pages/personal-settings', () => ({
  PersonalSettings: () => <h1>Personal settings route</h1>,
}))

import { AppRoutes, ProductRoutes } from '@/App'

describe('app route bootstrap gate', () => {
  it('keeps the About page and legacy version redirect outside the bootstrap gate', () => {
    mocks.appStatus = 'setup'
    render(
      <MemoryRouter initialEntries={['/version']}>
        <AppRoutes />
      </MemoryRouter>,
    )
    expect(screen.getByRole('heading', { name: 'About route' })).toBeInTheDocument()
  })

  it('renders the About page inside the product layout once ready', () => {
    mocks.appStatus = 'ready'
    render(
      <MemoryRouter initialEntries={['/about']}>
        <AppRoutes />
      </MemoryRouter>,
    )
    expect(screen.getByRole('heading', { name: 'Home route' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'About route' })).toBeInTheDocument()
  })

  it('keeps the diagnostics page outside the bootstrap gate', () => {
    mocks.appStatus = 'setup'
    render(
      <MemoryRouter initialEntries={['/diagnostics']}>
        <AppRoutes />
      </MemoryRouter>,
    )
    expect(screen.getByRole('heading', { name: 'Diagnostic log route' })).toBeInTheDocument()
  })

  it('renders the diagnostics page inside the product layout once ready', () => {
    mocks.appStatus = 'ready'
    render(
      <MemoryRouter initialEntries={['/diagnostics']}>
        <AppRoutes />
      </MemoryRouter>,
    )
    expect(screen.getByRole('heading', { name: 'Home route' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Diagnostic log route' })).toBeInTheDocument()
  })

  it.each([
    ['setup', 'Setup route'],
    ['loading', 'Loading route'],
    ['error', 'Error route'],
    ['ready', 'Home route'],
  ] as const)('shows the %s screen for ordinary routes', (status, title) => {
    mocks.appStatus = status
    render(
      <MemoryRouter initialEntries={['/home']}>
        <AppRoutes />
      </MemoryRouter>,
    )
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument()
  })
})

describe('central product route reachability', () => {
  for (const [path, title] of [
    ['/users/7/memories', 'User memories route'],
    ['/memories/9', 'Memory detail route'],
    ['/teams', 'Team list route'],
    ['/teams/create', 'Team form route'],
    ['/teams/2', 'Team detail route'],
    ['/teams/2/memories', 'Team memories route'],
    ['/teams/2/members', 'Team members route'],
    ['/usage', 'Performance route'],
    ['/performance', 'Performance route'],
    ['/performance/models/4%7Cgpt-x', 'Performance model detail route'],
    ['/account/2', 'Account detail route'],
    ['/admin', 'Admin route'],
    ['/settings', 'Personal settings route'],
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

  it('redirects the retired resources list to the unified Computer list', async () => {
    render(
      <MemoryRouter initialEntries={['/resources']}>
        <ProductRoutes />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('heading', { name: 'Computer list route' })).toBeInTheDocument()
  })
})
