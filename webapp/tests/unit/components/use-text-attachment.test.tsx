import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_TEXT_PREVIEW_SIZE,
  useTextAttachment,
} from '@/components/attachment-preview/use-text-attachment'

const read = vi.fn()
const readWorkfile = vi.fn()
const attachmentRef = 'mention://attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt'
const nextAttachmentRef = 'mention://attachment/20260815/f844b8a0-aa28-483a-ac3d-c6e81c71e054.txt'
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      read: (ref: string, signal: AbortSignal) =>
        ref.startsWith('mention://workfile/') ? readWorkfile(ref, signal) : read(ref, signal),
    },
  }),
}))

describe('useTextAttachment', () => {
  beforeEach(() => {
    read.mockReset()
    readWorkfile.mockReset()
  })

  it('reads Workfile content through the live relay and hides transport errors', async () => {
    readWorkfile.mockRejectedValue(new Error('host /private/work/report.md refused'))
    const { result } = renderHook(() => useTextAttachment('mention://workfile/12/345.md'))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(readWorkfile).toHaveBeenCalledWith(
      'mention://workfile/12/345.md',
      expect.any(AbortSignal),
    )
    expect(read).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({
      status: 'error',
      error: '工作区文件当前不可用',
    })
  })

  it('reads canonical content through Attachment SDK, never direct fetch', async () => {
    const directFetch = vi.spyOn(globalThis, 'fetch')
    read.mockResolvedValue(new Response('# Real proposal'))

    const { result } = renderHook(() => useTextAttachment(attachmentRef))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(read).toHaveBeenCalledWith(attachmentRef, expect.any(AbortSignal))
    expect(directFetch).not.toHaveBeenCalled()
    expect(result.current.content).toBe('# Real proposal')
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

    const { result } = renderHook(() => useTextAttachment(attachmentRef))
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.fileSize).toBe(MAX_TEXT_PREVIEW_SIZE)
  })

  it('reports a known oversized Content-Length as an error', async () => {
    read.mockResolvedValue({
      headers: new Headers({ 'Content-Length': String(MAX_TEXT_PREVIEW_SIZE + 1) }),
    })
    const { result } = renderHook(() => useTextAttachment(attachmentRef))
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '文件超过 2 MiB 文本预览上限',
    })
  })

  it('reports an oversized streamed body as an error and cancels the reader', async () => {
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
    const { result } = renderHook(() => useTextAttachment(attachmentRef))
    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '文件超过 2 MiB 文本预览上限',
    })
    expect(cancel).toHaveBeenCalledOnce()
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
    const { result } = renderHook(() => useTextAttachment(attachmentRef))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({ status: 'error', error: 'Server unavailable' })
    expect(directFetch).not.toHaveBeenCalled()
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

    const { result, rerender } = renderHook(({ ref }) => useTextAttachment(ref), {
      initialProps: { ref: attachmentRef },
    })
    await waitFor(() => expect(result.current.status).toBe('error'))
    rerender({ ref: nextAttachmentRef })
    expect(result.current.status).toBe('loading')
    await act(async () => {
      resolveSecond?.(new Response('next'))
    })
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.content).toBe('next')
  })
})
