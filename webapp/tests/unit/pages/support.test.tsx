import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  status: 'ready' as 'loading' | 'ready' | 'failed',
  manifest: null as null | {
    contact?: { imageUrl?: string; fallbackText?: string } | null
  },
}))

vi.mock('@/services/cloud-config', () => ({
  useCloudConfig: () => ({ status: state.status, manifest: state.manifest }),
}))
vi.mock('@/components/markdown/markdown-renderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}))

import { SupportPage } from '@/pages/support'

const FALLBACK_TEXT = '请访问 https://code.ezboti.com 联系开发者，备注「艺爪编程」。'
const CONTACT_FALLBACK = '请访问 https://example.com 联系我们。'
const IMAGE_URL = 'https://example.com/qr.png'

function renderPage() {
  return render(
    <MemoryRouter>
      <SupportPage />
    </MemoryRouter>,
  )
}

describe('Support page', () => {
  beforeEach(() => {
    state.status = 'ready'
    state.manifest = null
  })

  it('shows a loading state while the manifest is loading, even with cached contact', () => {
    state.status = 'loading'
    state.manifest = { contact: { imageUrl: IMAGE_URL, fallbackText: CONTACT_FALLBACK } }
    renderPage()

    expect(screen.getByRole('status', { name: '加载中' })).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
    expect(screen.queryByText(CONTACT_FALLBACK)).not.toBeInTheDocument()
    expect(screen.queryByText(FALLBACK_TEXT)).not.toBeInTheDocument()
  })

  it('shows the built-in fallback when there is no contact data', () => {
    renderPage()
    expect(screen.getByText(FALLBACK_TEXT)).toBeInTheDocument()
  })

  it('shows the built-in fallback when the request failed without a cached contact', () => {
    state.status = 'failed'
    renderPage()
    expect(screen.getByText(FALLBACK_TEXT)).toBeInTheDocument()
  })

  it('uses cloud fallbackText when there is no image', () => {
    state.manifest = { contact: { fallbackText: CONTACT_FALLBACK } }
    renderPage()
    expect(screen.getByText(CONTACT_FALLBACK)).toBeInTheDocument()
    expect(screen.queryByText(FALLBACK_TEXT)).not.toBeInTheDocument()
  })

  it('shows the cached contact image after loading ends', () => {
    state.status = 'failed'
    state.manifest = { contact: { imageUrl: IMAGE_URL, fallbackText: CONTACT_FALLBACK } }
    renderPage()

    expect(screen.getByRole('img', { name: '扫码加微信，备注「艺爪编程」' })).toHaveAttribute(
      'src',
      IMAGE_URL,
    )
    expect(screen.queryByText(FALLBACK_TEXT)).not.toBeInTheDocument()
  })

  it('falls back to fallbackText when the image fails to load', () => {
    state.manifest = { contact: { imageUrl: IMAGE_URL, fallbackText: CONTACT_FALLBACK } }
    renderPage()

    fireEvent.error(screen.getByRole('img', { name: '扫码加微信，备注「艺爪编程」' }))
    expect(screen.getByText(CONTACT_FALLBACK)).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()
  })
})
