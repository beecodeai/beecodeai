import { describe, expect, it, vi } from 'vitest'
import { countResponseBody } from '../src/response-byte-counter'

describe('countResponseBody', () => {
  it('propagates cancellation and reports bytes already consumed', async () => {
    const cancelled = vi.fn()
    const complete = vi.fn()
    const response = countResponseBody(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]))
          },
          cancel: cancelled,
        }),
      ),
      complete,
    )
    const reader = response.body?.getReader()

    expect((await reader?.read())?.value).toEqual(new Uint8Array([1, 2, 3]))
    await reader?.cancel('client disconnected')

    expect(cancelled).toHaveBeenCalledWith('client disconnected')
    expect(complete).toHaveBeenCalledWith(3, 'cancelled')
  })

  it('reports producer failure without swallowing the stream error', async () => {
    const complete = vi.fn()
    const failure = new Error('producer failed')
    const response = countResponseBody(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.error(failure)
          },
        }),
      ),
      complete,
    )

    await expect(response.text()).rejects.toThrow('producer failed')
    expect(complete).toHaveBeenCalledWith(0, 'failed')
  })
})
