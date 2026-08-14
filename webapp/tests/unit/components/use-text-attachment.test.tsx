import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_TEXT_PREVIEW_SIZE,
  useTextAttachment,
} from '@/components/attachment-preview/use-text-attachment'

const { read, getClient } = vi.hoisted(() => ({ read: vi.fn(), getClient: vi.fn() }))
vi.mock('@/services/agent-client', () => ({ getClient }))

function result(content: string, sizeBytes = new Blob([content]).size) {
  return {
    blob: new Blob([content], { type: 'text/plain' }),
    filename: 'note.txt',
    mediaType: 'text/plain',
    sizeBytes,
  }
}

describe('useTextAttachment', () => {
  beforeEach(() => {
    read.mockReset()
    getClient.mockReset()
    getClient.mockReturnValue({ attachment: { read } })
  })

  it('reads Task-bound canonical bytes through Attachment SDK, never direct fetch', async () => {
    const directFetch = vi.spyOn(globalThis, 'fetch')
    read.mockResolvedValue(result('# Real proposal'))
    const { result: hook } = renderHook(() => useTextAttachment('task-1', 'attachment://att-1'))

    await waitFor(() => expect(hook.current.status).toBe('ready'))
    expect(read).toHaveBeenCalledWith('task-1', 'attachment://att-1', expect.any(AbortSignal))
    expect(directFetch).not.toHaveBeenCalled()
    expect(hook.current.content).toBe('# Real proposal')
    directFetch.mockRestore()
  })

  it('allows exactly 2 MiB and reports larger validated bytes', async () => {
    read.mockResolvedValueOnce(result('x', MAX_TEXT_PREVIEW_SIZE))
    const exact = renderHook(() => useTextAttachment('task-1', 'attachment://att-exact'))
    await waitFor(() => expect(exact.result.current.status).toBe('ready'))
    expect(exact.result.current.fileSize).toBe(MAX_TEXT_PREVIEW_SIZE)
    exact.unmount()

    read.mockResolvedValueOnce(result('', MAX_TEXT_PREVIEW_SIZE + 1))
    const large = renderHook(() => useTextAttachment('task-1', 'attachment://att-large'))
    await waitFor(() => expect(large.result.current.status).toBe('too-large'))
    expect(large.result.current.fileSize).toBe(MAX_TEXT_PREVIEW_SIZE + 1)
  })

  it('exposes unavailable client errors', async () => {
    getClient.mockReturnValue(null)
    const { result: hook } = renderHook(() =>
      useTextAttachment('task-1', 'attachment://att-offline'),
    )
    await waitFor(() => expect(hook.current.status).toBe('error'))
    expect(hook.current).toMatchObject({
      status: 'error',
      error: 'Server client is not ready',
    })
    expect(read).not.toHaveBeenCalled()
  })

  it('clears stale state when Task/ref changes', async () => {
    let resolveSecond: ((value: ReturnType<typeof result>) => void) | undefined
    read.mockResolvedValueOnce(result('', MAX_TEXT_PREVIEW_SIZE + 1)).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSecond = resolve
      }),
    )
    const { result: hook, rerender } = renderHook(
      ({ taskId, ref }) => useTextAttachment(taskId, ref),
      { initialProps: { taskId: 'task-1', ref: 'attachment://att-large' } },
    )
    await waitFor(() => expect(hook.current.status).toBe('too-large'))
    rerender({ taskId: 'task-2', ref: 'attachment://att-next' })
    expect(hook.current.status).toBe('loading')
    await act(async () => resolveSecond?.(result('next')))
    await waitFor(() => expect(hook.current.status).toBe('ready'))
    expect(hook.current.content).toBe('next')
  })
})
