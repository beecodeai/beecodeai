import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigationType } from 'react-router'
import { describe, expect, it } from 'vitest'
import { PageHeader } from '@/components/page-header'

function Probe() {
  const location = useLocation()
  const navigationType = useNavigationType()
  return <p>{`${location.pathname}:${navigationType}`}</p>
}

describe('PageHeader fallback', () => {
  it('uses fallbackPath when the initial entry has no history', () => {
    render(
      <MemoryRouter initialEntries={['/about']}>
        <PageHeader title="关于" backButton fallbackPath="/help" />
        <Probe />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(screen.getByText('/help:PUSH')).toBeInTheDocument()
  })

  it('uses history back when there is a previous entry', () => {
    render(
      <MemoryRouter initialEntries={['/home?tab=profile', '/about']} initialIndex={1}>
        <PageHeader title="关于" backButton fallbackPath="/help" />
        <Probe />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(screen.getByText('/home:POP')).toBeInTheDocument()
  })
})
