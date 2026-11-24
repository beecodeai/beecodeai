import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  status: 'loading' as 'loading' | 'ready' | 'failed',
  announcement: null as null | { id: string; title: string; body: string; endsAt: string | null },
}))

vi.mock('@/services/cloud-config', () => ({
  useCloudConfig: () => ({
    status: state.status,
    manifest: state.announcement ? { announcement: state.announcement } : null,
  }),
}))

vi.mock('@/components/download-card', () => ({
  DownloadCard: () => <div>下载安装包区</div>,
}))
vi.mock('@/services/announcement', () => ({
  isAnnouncementActive: () => true,
}))

import { HelpCenterPage } from '@/pages/help-center'

function announcementRow() {
  return screen.getByText('公告').closest('button')
}

describe('Help center announcement row', () => {
  it('renders the download card', () => {
    render(
      <MemoryRouter>
        <HelpCenterPage />
      </MemoryRouter>,
    )
    expect(screen.getByText('下载安装包区')).toBeInTheDocument()
  })

  beforeEach(() => {
    state.status = 'loading'
    state.announcement = {
      id: 'a1',
      title: 'Docker 版本要求',
      body: '正文',
      endsAt: null,
    }
  })

  it('shows loading instead of a cached announcement', () => {
    render(
      <MemoryRouter>
        <HelpCenterPage />
      </MemoryRouter>,
    )
    expect(announcementRow()).not.toBeDisabled()
    expect(announcementRow()).toHaveTextContent('正在加载公告…')
    expect(screen.queryByText('Docker 版本要求')).not.toBeInTheDocument()
  })

  it('shows 暂无公告 when the request ends without an announcement', () => {
    state.status = 'ready'
    state.announcement = null
    render(
      <MemoryRouter>
        <HelpCenterPage />
      </MemoryRouter>,
    )
    expect(announcementRow()).not.toBeDisabled()
    expect(announcementRow()).toHaveTextContent('暂无公告')
  })

  it('shows 未获取到公告 when the request failed and there is no cached announcement', () => {
    state.status = 'failed'
    state.announcement = null
    render(
      <MemoryRouter>
        <HelpCenterPage />
      </MemoryRouter>,
    )
    expect(announcementRow()).not.toBeDisabled()
    expect(announcementRow()).toHaveTextContent('未获取到公告')
  })

  it('shows the cached announcement after loading ends', () => {
    state.status = 'failed'
    render(
      <MemoryRouter>
        <HelpCenterPage />
      </MemoryRouter>,
    )
    expect(announcementRow()).not.toBeDisabled()
    expect(announcementRow()).toHaveTextContent('Docker 版本要求')
  })
})
