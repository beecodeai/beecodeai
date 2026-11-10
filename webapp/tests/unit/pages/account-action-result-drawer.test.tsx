import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockCopyToClipboard = vi.hoisted(() => vi.fn())

vi.mock('copy-to-clipboard', () => ({
  default: (text: string) => mockCopyToClipboard(text),
}))

import {
  type AccountActionResult,
  AccountActionResultDrawer,
} from '@/pages/account-action-result-drawer'

const RESULT: AccountActionResult = {
  account: 'invitee@example.test',
  code: 'ABC123DEF456',
  url: 'https://app.example.test/invite?code=ABC123DEF456',
  expiresAt: Date.now() + 3_600_000,
  kind: 'invite',
}

beforeEach(() => {
  vi.clearAllMocks()
  mockCopyToClipboard.mockResolvedValue(true)
})

function renderDrawer(result: AccountActionResult | null = RESULT) {
  return render(<AccountActionResultDrawer result={result} onClose={() => {}} />)
}

describe('AccountActionResultDrawer', () => {
  it('copies the invite code through the unified clipboard and shows copied feedback', async () => {
    renderDrawer()

    fireEvent.click(screen.getByRole('button', { name: '复制邀请码' }))

    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledWith(RESULT.code))
    expect(await screen.findByRole('button', { name: '已复制' })).toBeInTheDocument()
    // Web 链接按钮的反馈独立，不受邀请码复制影响。
    expect(screen.getByRole('button', { name: '复制 Web 链接' })).toBeInTheDocument()
  })

  it('copies the web link independently', async () => {
    renderDrawer()

    fireEvent.click(screen.getByRole('button', { name: '复制 Web 链接' }))

    await waitFor(() => expect(mockCopyToClipboard).toHaveBeenCalledWith(RESULT.url))
    expect(await screen.findByRole('button', { name: '已复制' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制邀请码' })).toBeInTheDocument()
  })

  it('labels the copy action as reset code for reset results', async () => {
    renderDrawer({ ...RESULT, kind: 'reset' })

    expect(screen.getByRole('button', { name: '复制重置码' })).toBeInTheDocument()
  })

  it('makes the displayed code and link manually selectable inside the drawer', () => {
    renderDrawer()

    // Vaul 抽屉默认 user-select:none 并吞拖动，这两处才能让长按/拖选复制可用。
    for (const text of [RESULT.code, RESULT.url]) {
      const el = screen.getByText(text)
      expect(el).toHaveClass('selectable-text')
      expect(el).toHaveAttribute('data-vaul-no-drag')
    }
  })
})
