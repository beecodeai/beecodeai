import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_TEXT_PREVIEW_SIZE,
  useTextAttachment,
} from '@/components/attachment-preview/use-text-attachment'

const read = vi.fn()
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ attachment: { read } }),
}))

describe('useTextAttachment', () => {
  beforeEach(() => read.mockReset())

  it('reads canonical content through Attachment SDK, never direct fetch', async () => {
    const directFetch = vi.spyOn(globalThis, 'fetch')
    read.mockResolvedValue(new Response('# Real proposal'))
    const fallback = vi.fn()

    const { result } = renderHook(() => useTextAttachment('attachment://att-1', fallback))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(read).toHaveBeenCalledWith('attachment://att-1', expect.any(AbortSignal))
    expect(directFetch).not.toHaveBeenCalled()
    expect(result.current.content).toBe('# Real proposal')
    expect(fallback).not.toHaveBeenCalled()
    directFetch.mockRestore()
  })

  it('allows a text attachment exactly at the 2 MiB boundary', async () => {
    const chunk = new Uint8Array(MAX_TEXT_PREVIEW_SIZE)
    read.mockResolvedValue({
      headers: new Headers({ 'Content-Length': String(MAX_TEXT_PREVIEW_SIZE) }),
      body: {
        getReader: () => ({
          read: vi
            .fn()
            .mockResolvedValueOnce({ done: false, value: chunk })
            .mockResolvedValueOnce({ done: true }),
          cancel: vi.fn(),
        }),
      },
    })

    const { result } = renderHook(() => useTextAttachment('attachment://att-exact', vi.fn()))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.fileSize).toBe(MAX_TEXT_PREVIEW_SIZE)
  })

  it('reports a known oversized Content-Length without fallback', async () => {
    read.mockResolvedValue({
      headers: new Headers({ 'Content-Length': String(MAX_TEXT_PREVIEW_SIZE + 1) }),
    })
    const fallback = vi.fn()
    const { result } = renderHook(() => useTextAttachment('attachment://att-large', fallback))
    await waitFor(() => expect(result.current.status).toBe('too-large'))
    expect(fallback).not.toHaveBeenCalled()
  })

  it('reports an oversized streamed body and cancels the reader', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    read.mockResolvedValue({
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValueOnce({
            done: false,
            value: new Uint8Array(MAX_TEXT_PREVIEW_SIZE + 1),
          }),
          cancel,
        }),
      },
    })
    const fallback = vi.fn()
    const { result } = renderHook(() => useTextAttachment('attachment://att-stream', fallback))
    await waitFor(() => expect(result.current.status).toBe('too-large'))
    expect(cancel).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
  })

  it('exposes SDK read failures without attempting direct fetch', async () => {
    const directFetch = vi.spyOn(globalThis, 'fetch')
    read.mockResolvedValue({
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockRejectedValue(new Error('Server unavailable')),
          cancel: vi.fn(),
        }),
      },
    })
    const fallback = vi.fn()
    const { result } = renderHook(() => useTextAttachment('attachment://att-offline', fallback))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({ status: 'error', error: 'Server unavailable' })
    expect(directFetch).not.toHaveBeenCalled()
    expect(fallback).toHaveBeenCalledOnce()
    directFetch.mockRestore()
  })

  it('clears stale state when the canonical ref changes', async () => {
    let resolveSecond: ((response: Response) => void) | undefined
    read
      .mockResolvedValueOnce({
        headers: new Headers({ 'Content-Length': String(MAX_TEXT_PREVIEW_SIZE + 1) }),
      })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSecond = resolve
        }),
      )

    const { result, rerender } = renderHook(({ ref }) => useTextAttachment(ref, vi.fn()), {
      initialProps: { ref: 'attachment://att-large' },
    })
    await waitFor(() => expect(result.current.status).toBe('too-large'))
    rerender({ ref: 'attachment://att-next' })
    expect(result.current.status).toBe('loading')
    await act(async () => {
      resolveSecond?.(new Response('next'))
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.content).toBe('next')
  })
})
