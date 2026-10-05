import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_TEXT_PREVIEW_SIZE,
  useTextAttachment,
} from '@/components/attachment-preview/use-text-attachment'

const attachmentRef = 'mention://attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt'
const workfileRef = 'mention://workfile/12/345.md'
const accessUrl = 'https://server.test/api/file/access/abc?accessToken=1.sig'

const { mockCreateAccessUrl, mockReadAccess } = vi.hoisted(() => ({
  mockCreateAccessUrl: vi.fn(),
  mockReadAccess: vi.fn(),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: { createAccessUrl: mockCreateAccessUrl, readAccess: mockReadAccess },
  }),
}))

const onClose = vi.fn()

describe('useTextAttachment', () => {
  beforeEach(() => {
    mockCreateAccessUrl.mockReset().mockResolvedValue({ accessPath: accessUrl })
    mockReadAccess.mockReset()
    onClose.mockClear()
  })

  it('performs a single signature URL lookup and streams the probed response', async () => {
    mockReadAccess.mockResolvedValue(new Response('hello preview'))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(mockCreateAccessUrl).toHaveBeenCalledExactlyOnceWith(attachmentRef)
    expect(mockReadAccess).toHaveBeenCalledWith(accessUrl, expect.anything())
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'text',
      content: 'hello preview',
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('derives markdown disposition from text/markdown responses', async () => {
    mockReadAccess.mockResolvedValue(
      new Response('# Doc', {
        headers: { 'content-type': 'text/markdown; charset=utf-8' },
      }),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({ status: 'ready', disposition: 'markdown' })
  })

  it('closes the preview for external MIME responses without an onExternal handler', async () => {
    mockReadAccess.mockResolvedValue(
      new Response('%PDF-1.4', {
        headers: { 'content-length': '8', 'content-type': 'application/pdf' },
      }),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(result.current.status).toBe('loading')
    expect(mockReadAccess).toHaveBeenCalledOnce()
  })

  it('hands external MIME responses to onExternal when provided', async () => {
    mockReadAccess.mockResolvedValue(
      new Response('%PDF-1.4', {
        headers: { 'content-length': '8', 'content-type': 'application/pdf' },
      }),
    )
    const onExternal = vi.fn()
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose, onExternal))

    await waitFor(() => expect(onExternal).toHaveBeenCalledWith(accessUrl))
    expect(onClose).toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
  })

  it('returns the access URL for media MIME without reading the body', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    mockReadAccess.mockResolvedValue({
      headers: new Headers({ 'content-type': 'video/mp4', 'content-length': '2048' }),
      body: { cancel },
    })
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'media',
      mediaUrl: accessUrl,
      mediaType: 'video/mp4',
      fileSize: 2048,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('returns the access URL for image MIME without reading the body', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    mockReadAccess.mockResolvedValue({
      headers: new Headers({ 'content-type': 'image/svg+xml', 'content-length': '120' }),
      body: { cancel },
    })
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'image',
      imageUrl: accessUrl,
      fileSize: 120,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('reports a known oversized Content-Length as an error', async () => {
    mockReadAccess.mockResolvedValue(
      new Response(null, {
        headers: {
          'content-length': String(MAX_TEXT_PREVIEW_SIZE + 1),
          'content-type': 'text/plain',
        },
      }),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '文件超过 2 MiB 文本预览上限',
    })
  })

  it('reports an oversized streamed body as an error and cancels the reader', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    mockReadAccess.mockResolvedValue({
      headers: new Headers({ 'content-type': 'text/plain' }),
      body: {
        cancel,
        getReader: () => ({
          read: vi.fn().mockResolvedValueOnce({
            done: false,
            value: new Uint8Array(MAX_TEXT_PREVIEW_SIZE + 1),
          }),
          cancel,
        }),
      },
    })
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '文件超过 2 MiB 文本预览上限',
    })
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('hides Workfile transport errors behind the friendly message', async () => {
    mockReadAccess.mockRejectedValue(new Error('host /private/work/report.md refused'))
    const { result } = renderHook(() => useTextAttachment(workfileRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '工作区文件当前不可用',
    })
  })

  it('allows a text attachment exactly at the 2 MiB boundary', async () => {
    const chunk = new Uint8Array(MAX_TEXT_PREVIEW_SIZE)
    mockReadAccess.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(chunk)
            controller.close()
          },
        }),
        {
          headers: {
            'content-length': String(MAX_TEXT_PREVIEW_SIZE),
            'content-type': 'text/plain',
          },
        },
      ),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.fileSize).toBe(MAX_TEXT_PREVIEW_SIZE)
  })

  it('aborts probes that exceed the 30s timeout and reports it in the error state', async () => {
    vi.useFakeTimers()
    try {
      mockReadAccess.mockImplementation(
        (_url: string, signal?: AbortSignal) =>
          new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener('abort', () =>
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
            )
          }),
      )
      const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))
      await vi.advanceTimersByTimeAsync(30_000)
      await vi.waitFor(() => expect(result.current.status).toBe('error'))
      expect(result.current).toMatchObject({
        status: 'error',
        error: '文件读取超时，请稍后重试',
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
