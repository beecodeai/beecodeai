import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_TEXT_PREVIEW_SIZE,
  useTextAttachment,
} from '@/components/attachment-preview/use-text-attachment'

describe('useTextAttachment', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('loads the real proposal size above the former 100 KiB limit', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Length': '116901' }),
      text: () => Promise.resolve('# Real proposal'),
    })
    const fallback = vi.fn()

    const { result } = renderHook(() => useTextAttachment('http://localhost/proposal.md', fallback))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.content).toBe('# Real proposal')
    expect(fallback).not.toHaveBeenCalled()
  })

  it('allows a text attachment exactly at the 2 MiB boundary', async () => {
    const chunk = new Uint8Array(MAX_TEXT_PREVIEW_SIZE)
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Length': String(MAX_TEXT_PREVIEW_SIZE) }),
      body: {
        getReader: () => ({
          read: vi
            .fn()
            .mockResolvedValueOnce({ done: false, value: chunk })
            .mockResolvedValueOnce({ done: true, value: undefined }),
          cancel: vi.fn(),
        }),
      },
    })

    const { result } = renderHook(() =>
      useTextAttachment('http://localhost/exact-limit.txt', vi.fn()),
    )

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.fileSize).toBe(MAX_TEXT_PREVIEW_SIZE)
  })

  it('reports a known oversized Content-Length without falling back', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'Content-Length': String(MAX_TEXT_PREVIEW_SIZE + 1) }),
    })
    const fallback = vi.fn()

    const { result } = renderHook(() => useTextAttachment('http://localhost/large.md', fallback))

    await waitFor(() => expect(result.current.status).toBe('too-large'))
    expect(result.current.fileSize).toBe(MAX_TEXT_PREVIEW_SIZE + 1)
    expect(fallback).not.toHaveBeenCalled()
  })

  it('reports an oversized streamed body and cancels the reader', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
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

    const { result } = renderHook(() => useTextAttachment('http://localhost/stream.md', fallback))

    await waitFor(() => expect(result.current.status).toBe('too-large'))
    expect(cancel).toHaveBeenCalledOnce()
    expect(fallback).not.toHaveBeenCalled()
  })

  it('keeps the existing fallback for network failures', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('offline'))
    const fallback = vi.fn()

    renderHook(() => useTextAttachment('http://localhost/offline.md', fallback))

    await waitFor(() => expect(fallback).toHaveBeenCalledOnce())
  })

  it('clears a stale oversized state when the URL changes', async () => {
    let resolveSecond: ((response: unknown) => void) | undefined
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'Content-Length': String(MAX_TEXT_PREVIEW_SIZE + 1) }),
      })
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSecond = resolve
        }),
      )

    const { result, rerender } = renderHook(({ url }) => useTextAttachment(url, vi.fn()), {
      initialProps: { url: 'http://localhost/large.md' },
    })
    await waitFor(() => expect(result.current.status).toBe('too-large'))

    rerender({ url: 'http://localhost/next.md' })
    expect(result.current.status).toBe('loading')

    await act(async () => {
      resolveSecond?.({
        ok: true,
        headers: new Headers(),
        text: () => Promise.resolve('next'),
      })
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.content).toBe('next')
  })
})
