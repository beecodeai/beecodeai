import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MAX_TEXT_PREVIEW_SIZE,
  useTextAttachment,
} from '@/components/attachment-preview/use-text-attachment'

const attachmentRef = 'mention://attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt'
const workfileRef = 'mention://workfile/12/345.md'
const accessUrl = 'https://server.test/api/file/access/abc?accessToken=1.sig'

const { mockCreateAccessUrl, mockHeadAccess, mockReadAccess } = vi.hoisted(() => ({
  mockCreateAccessUrl: vi.fn(),
  mockHeadAccess: vi.fn(),
  mockReadAccess: vi.fn(),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    file: {
      createAccessUrl: mockCreateAccessUrl,
      headAccess: mockHeadAccess,
      readAccess: mockReadAccess,
    },
  }),
}))

const onClose = vi.fn()

function headResponse(headers: Record<string, string>): Response {
  return new Response(null, { headers })
}

describe('useTextAttachment', () => {
  beforeEach(() => {
    mockCreateAccessUrl.mockReset().mockResolvedValue({ accessPath: accessUrl })
    mockHeadAccess.mockReset()
    mockReadAccess.mockReset()
    onClose.mockClear()
  })

  it('performs a HEAD metadata lookup then streams the text body over GET', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({ 'content-type': 'text/plain', 'content-length': '13' }),
    )
    mockReadAccess.mockResolvedValue(new Response('hello preview'))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(mockCreateAccessUrl).toHaveBeenCalledExactlyOnceWith(attachmentRef)
    expect(mockHeadAccess).toHaveBeenCalledWith(accessUrl, expect.anything())
    expect(mockReadAccess).toHaveBeenCalledWith(accessUrl, expect.anything())
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'text',
      content: 'hello preview',
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('derives markdown disposition from text/markdown responses', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({ 'content-type': 'text/markdown; charset=utf-8' }),
    )
    mockReadAccess.mockResolvedValue(new Response('# Doc'))
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({ status: 'ready', disposition: 'markdown' })
  })

  it('closes the preview for external MIME responses without reading a body', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({ 'content-type': 'application/pdf', 'content-length': '8' }),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(result.current.status).toBe('loading')
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('hands external MIME responses to onExternal when provided', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({ 'content-type': 'application/pdf', 'content-length': '8' }),
    )
    const onExternal = vi.fn()
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose, onExternal))

    await waitFor(() => expect(onExternal).toHaveBeenCalledWith(accessUrl))
    expect(onClose).toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the access URL for media MIME without a body request', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({ 'content-type': 'video/mp4', 'content-length': '2048' }),
    )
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
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('treats audio MIME the same as video (media playback)', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({ 'content-type': 'audio/mpeg', 'content-length': '4096' }),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'media',
      mediaUrl: accessUrl,
      mediaType: 'audio/mpeg',
      fileSize: 4096,
    })
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the access URL for image MIME without a body request', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({ 'content-type': 'image/svg+xml', 'content-length': '120' }),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'image',
      imageUrl: accessUrl,
      fileSize: 120,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the access URL for HTML without a body request', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({ 'content-type': 'text/html; charset=utf-8', 'content-length': '2048' }),
    )
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'html',
      htmlUrl: accessUrl,
      fileSize: 2048,
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('returns the Workfile relay URL for HTML without a body request', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({ 'content-type': 'text/html; charset=utf-8', 'content-length': '512' }),
    )
    const { result } = renderHook(() =>
      useTextAttachment('mention://workfile/12/345.html', onClose),
    )

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({
      status: 'ready',
      disposition: 'html',
      htmlUrl: accessUrl,
      fileSize: 512,
    })
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('hands a known oversized text file to external without issuing a GET', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({
        'content-type': 'text/plain',
        'content-length': String(MAX_TEXT_PREVIEW_SIZE + 1),
      }),
    )
    const onExternal = vi.fn()
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose, onExternal))

    await waitFor(() => expect(onExternal).toHaveBeenCalledWith(accessUrl))
    expect(onClose).toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
    expect(mockReadAccess).not.toHaveBeenCalled()
  })

  it('cancels an oversized streamed body and hands it to external', async () => {
    mockHeadAccess.mockResolvedValue(headResponse({ 'content-type': 'text/plain' }))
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
    const onExternal = vi.fn()
    const { result } = renderHook(() => useTextAttachment(attachmentRef, onClose, onExternal))

    await waitFor(() => expect(onExternal).toHaveBeenCalledWith(accessUrl))
    expect(onClose).toHaveBeenCalled()
    expect(result.current.status).toBe('loading')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('hides Workfile transport errors behind the friendly message', async () => {
    mockHeadAccess.mockRejectedValue(new Error('host /private/work/report.md refused'))
    const { result } = renderHook(() => useTextAttachment(workfileRef, onClose))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '工作区文件当前不可用',
    })
  })

  it('allows a text attachment exactly at the 2 MiB boundary', async () => {
    mockHeadAccess.mockResolvedValue(
      headResponse({
        'content-type': 'text/plain',
        'content-length': String(MAX_TEXT_PREVIEW_SIZE),
      }),
    )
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

  it('aborts metadata probes that exceed the 30s timeout and reports it in the error state', async () => {
    vi.useFakeTimers()
    try {
      mockHeadAccess.mockImplementation(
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
