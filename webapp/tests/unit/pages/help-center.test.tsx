import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  phase: 'loading' as 'loading' | 'ready' | 'error',
  announcement: null as null | { id: string; title: string; body: string; endsAt: string | null },
}))

vi.mock('@/services/cloud-config', () => ({
  useCloudConfig: () => ({
    phase: state.phase,
    manifest: state.announcement ? { announcement: state.announcement } : null,
  }),
}))

vi.mock('@/services/local-runtime', () => ({ hasLocalRuntime: () => true }))
vi.mock('@/services/announcement', () => ({
  isAnnouncementActive: () => true,
}))

import { HelpCenterPage } from '@/pages/help-center'

function announcementRow() {
  return screen.getByText('公告').closest('button')
}

describe('Help center announcement row', () => {
  beforeEach(() => {
    state.phase = 'loading'
    state.announcement = null
  })

  it('disables while loading', () => {
    render(
      <MemoryRouter>
        <HelpCenterPage />
      </MemoryRouter>,
    )
    expect(announcementRow()).toBeDisabled()
  })

  it('disables when there is no announcement', () => {
    state.phase = 'ready'
    render(
      <MemoryRouter>
        <HelpCenterPage />
      </MemoryRouter>,
    )
    expect(announcementRow()).toBeDisabled()
  })

  it('enables on error so the user can retry', () => {
    state.phase = 'error'
    render(
      <MemoryRouter>
        <HelpCenterPage />
      </MemoryRouter>,
    )
    expect(announcementRow()).not.toBeDisabled()
  })
})
