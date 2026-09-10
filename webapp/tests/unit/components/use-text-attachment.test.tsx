import { renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  MAX_TEXT_PREVIEW_SIZE,
  useTextAttachment,
} from '@/components/attachment-preview/use-text-attachment'

const attachmentRef = 'mention://attachment/20260815/45dddb66-4d87-438b-abb2-02af9e4a0951.txt'
const workfileRef = 'mention://workfile/12/345.md'

function makeSource(
  response: Response,
  ref: string = attachmentRef,
): { ref: string; response: Response; abort: AbortController } & {
  abortSpy: ReturnType<typeof vi.fn>
} {
  const abort = new AbortController()
  const abortSpy = vi.spyOn(abort, 'abort')
  return { ref, response, abort, abortSpy }
}

describe('useTextAttachment', () => {
  it('reads streamed content from the probed response', async () => {
    const src = makeSource(new Response('# Real proposal'))
    const { result } = renderHook(() => useTextAttachment(src))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current).toMatchObject({ status: 'ready', content: '# Real proposal' })
  })

  it('hides Workfile transport errors behind the friendly message', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('host /private/work/report.md refused'))
      },
    })
    const src = makeSource(
      new Response(stream, { headers: { 'content-length': '10' } }),
      workfileRef,
    )
    const { result } = renderHook(() => useTextAttachment(src))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '工作区文件当前不可用',
    })
  })

  it('exposes plain transport errors for attachments', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error('Server unavailable'))
      },
    })
    const src = makeSource(new Response(stream, { headers: { 'content-length': '10' } }))
    const { result } = renderHook(() => useTextAttachment(src))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({ status: 'error', error: 'Server unavailable' })
  })

  it('allows a text attachment exactly at the 2 MiB boundary', async () => {
    const chunk = new Uint8Array(MAX_TEXT_PREVIEW_SIZE)
    const src = makeSource(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(chunk)
            controller.close()
          },
        }),
        { headers: { 'content-length': String(MAX_TEXT_PREVIEW_SIZE) } },
      ),
    )
    const { result } = renderHook(() => useTextAttachment(src))

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.fileSize).toBe(MAX_TEXT_PREVIEW_SIZE)
  })

  it('reports a known oversized Content-Length as an error and aborts the source', async () => {
    const src = makeSource(
      new Response(null, { headers: { 'content-length': String(MAX_TEXT_PREVIEW_SIZE + 1) } }),
    )
    const { result } = renderHook(() => useTextAttachment(src))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '文件超过 2 MiB 文本预览上限',
    })
    expect(src.abortSpy).toHaveBeenCalled()
  })

  it('reports an oversized streamed body as an error and cancels the reader', async () => {
    const src = makeSource(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(MAX_TEXT_PREVIEW_SIZE + 1))
          },
        }),
        { headers: {} },
      ),
    )
    const { result } = renderHook(() => useTextAttachment(src))

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current).toMatchObject({
      status: 'error',
      error: '文件超过 2 MiB 文本预览上限',
    })
  })

  it('clears stale state when the probed response changes', async () => {
    const first = makeSource(
      new Response(null, { headers: { 'content-length': String(MAX_TEXT_PREVIEW_SIZE + 1) } }),
    )
    const second = makeSource(new Response('next'))
    const { result, rerender } = renderHook(
      ({ src }: { src: { ref: string; response: Response; abort: AbortController } }) =>
        useTextAttachment(src),
      { initialProps: { src: first } },
    )
    await waitFor(() => expect(result.current.status).toBe('error'))

    rerender({ src: second })
    // 新响应生效：旧错误态被替换，内容来自新探测响应
    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.content).toBe('next')
  })

  it('aborts the probed response when unmounted', async () => {
    const src = makeSource(new Response('slow'))
    const { unmount } = renderHook(() => useTextAttachment(src))
    unmount()
    expect(src.abortSpy).toHaveBeenCalled()
  })
})
