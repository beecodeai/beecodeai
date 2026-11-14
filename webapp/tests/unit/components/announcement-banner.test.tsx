import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  readId: null as string | null,
  active: true,
  status: 'ready' as 'loading' | 'ready' | 'failed',
}))

vi.mock('@/services/cloud-config', () => ({
  useCloudConfig: () => ({
    status: state.status,
    manifest: {
      announcement: {
        id: 'a1',
        title: '重要版本：请升级到 20261113 构建',
        body: '正文',
        endsAt: null,
      },
    },
  }),
}))

vi.mock('@/services/announcement', () => ({
  useAnnouncementReadId: () => state.readId,
  isAnnouncementActive: () => state.active,
}))

import { AnnouncementBanner } from '@/components/announcement-banner'

describe('AnnouncementBanner', () => {
  beforeEach(() => {
    state.readId = null
    state.active = true
    state.status = 'ready'
  })

  it('shows an unread announcement and has an accessible label', () => {
    render(
      <MemoryRouter>
        <AnnouncementBanner />
      </MemoryRouter>,
    )
    expect(screen.getByRole('button', { name: '查看公告' })).toBeInTheDocument()
    expect(screen.getByText('重要版本：请升级到 20261113 构建')).toBeInTheDocument()
  })

  it('hides a cached announcement while the manifest is loading', () => {
    state.status = 'loading'
    render(
      <MemoryRouter>
        <AnnouncementBanner />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('button', { name: '查看公告' })).not.toBeInTheDocument()
  })

  it('hides read announcements', () => {
    state.readId = 'a1'
    render(
      <MemoryRouter>
        <AnnouncementBanner />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('button', { name: '查看公告' })).not.toBeInTheDocument()
  })

  it('hides expired announcements', () => {
    state.active = false
    render(
      <MemoryRouter>
        <AnnouncementBanner />
      </MemoryRouter>,
    )
    expect(screen.queryByRole('button', { name: '查看公告' })).not.toBeInTheDocument()
  })
})
