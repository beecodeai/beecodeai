import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  status: 'ready' as 'loading' | 'ready' | 'failed',
  manifest: null as null | {
    announcement: { id: string; title: string; body: string; endsAt: string | null }
  },
  active: true,
  readId: null as string | null,
}))

vi.mock('@/services/cloud-config', () => ({
  useCloudConfig: () => ({ status: state.status, manifest: state.manifest }),
}))
vi.mock('@/services/announcement', () => ({
  isAnnouncementActive: () => state.active,
  markAnnouncementRead: vi.fn(),
  useAnnouncementReadId: () => state.readId,
}))
vi.mock('@/components/markdown/markdown-renderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))

import { AnnouncementsPage } from '@/pages/announcements'

const ANNOUNCEMENT = {
  id: 'a1',
  title: 'Docker 版本要求',
  body: '请先升级到 Docker 24 以上。',
  endsAt: null,
}

function renderPage() {
  return render(
    <MemoryRouter>
      <AnnouncementsPage />
    </MemoryRouter>,
  )
}

describe('Announcements page', () => {
  beforeEach(() => {
    state.status = 'ready'
    state.manifest = null
    state.active = true
    state.readId = null
  })

  it('shows a loading state while the manifest is loading, not cached content', () => {
    state.status = 'loading'
    state.manifest = { announcement: ANNOUNCEMENT }
    renderPage()

    expect(screen.getByRole('status', { name: '加载中' })).toBeInTheDocument()
    expect(screen.queryByText(ANNOUNCEMENT.title)).not.toBeInTheDocument()
    expect(screen.queryByText('暂无公告')).not.toBeInTheDocument()
    expect(screen.queryByText('未获取到公告')).not.toBeInTheDocument()
  })

  it('shows 暂无公告 and the shared description when the request ends without an announcement', () => {
    renderPage()

    expect(screen.getByText('暂无公告')).toBeInTheDocument()
    expect(screen.getByText('有新的产品通知时会显示在这里')).toBeInTheDocument()
    expect(screen.queryByText('未获取到公告')).not.toBeInTheDocument()
  })

  it('shows 未获取到公告 with the same description when the request failed and there is no cache', () => {
    state.status = 'failed'
    renderPage()

    expect(screen.getByText('未获取到公告')).toBeInTheDocument()
    expect(screen.getByText('有新的产品通知时会显示在这里')).toBeInTheDocument()
    expect(screen.queryByText('暂无公告')).not.toBeInTheDocument()
  })

  it('shows the cached announcement after loading ends', () => {
    state.status = 'failed'
    state.manifest = { announcement: ANNOUNCEMENT }
    renderPage()

    expect(screen.getByRole('heading', { name: ANNOUNCEMENT.title })).toBeInTheDocument()
    expect(screen.getByText(ANNOUNCEMENT.body)).toBeInTheDocument()
    expect(screen.queryByText('未获取到公告')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '知道了' })).toBeInTheDocument()
  })

  it('hides the 知道了 button for a read announcement', () => {
    state.manifest = { announcement: ANNOUNCEMENT }
    state.readId = ANNOUNCEMENT.id
    renderPage()

    expect(screen.getByRole('heading', { name: ANNOUNCEMENT.title })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '知道了' })).not.toBeInTheDocument()
  })

  it('shows the empty state for an expired announcement', () => {
    state.active = false
    state.manifest = { announcement: ANNOUNCEMENT }
    renderPage()

    expect(screen.getByText('暂无公告')).toBeInTheDocument()
    expect(screen.queryByText(ANNOUNCEMENT.title)).not.toBeInTheDocument()
  })
})
