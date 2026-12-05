import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const runtime = vi.hoisted(() => ({ status: 'login' as string }))
const pendingShare = vi.hoisted(() => vi.fn())

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ status: runtime.status }),
}))
vi.mock('@/services/share-target-native', () => ({
  getPendingShare: pendingShare,
  addShareReceivedListener: async () => null,
  clearPendingShare: async () => undefined,
  readSharedItem: async () => new File(['x'], 'x.png', { type: 'image/png' }),
}))
vi.mock('@/components/share/share-to-task-panel', () => ({
  ShareToTaskPanel: ({ sharing }: { sharing: { id: string } | null }) =>
    sharing ? <div>panel:{sharing.id}</div> : null,
}))

import { ShareToTaskHost } from '@/components/share/share-to-task-host'

const share = {
  id: 'share-9',
  receivedAt: 1,
  text: '分享的文字',
  subject: null,
  items: [],
}

describe('ShareToTaskHost：等进入业务再打开面板', () => {
  beforeEach(() => {
    runtime.status = 'login'
    pendingShare.mockReset().mockResolvedValue(share)
  })

  it('未就绪时收到分享不渲染面板，进入业务后同一个分享自动打开', async () => {
    const { rerender } = render(<ShareToTaskHost />)
    await waitFor(() => expect(pendingShare).toHaveBeenCalled())
    expect(screen.queryByText(/panel:/)).not.toBeInTheDocument()

    runtime.status = 'ready'
    rerender(<ShareToTaskHost />)
    expect(await screen.findByText('panel:share-9')).toBeInTheDocument()
  })

  it('已就绪时直接打开面板', async () => {
    runtime.status = 'ready'
    render(<ShareToTaskHost />)
    expect(await screen.findByText('panel:share-9')).toBeInTheDocument()
  })

  it('没有待处理的分享时不渲染面板', async () => {
    pendingShare.mockResolvedValue(null)
    runtime.status = 'ready'
    render(<ShareToTaskHost />)
    await waitFor(() => expect(pendingShare).toHaveBeenCalled())
    expect(screen.queryByText(/panel:/)).not.toBeInTheDocument()
  })
})
