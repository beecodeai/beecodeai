export type StreamTermination = 'completed' | 'cancelled' | 'failed'

export function countResponseBody(
  response: Response,
  complete: (bytes: number, termination: StreamTermination) => void,
): Response {
  if (!response.body) {
    complete(0, 'completed')
    return response
  }

  const reader = response.body.getReader()
  let bytes = 0
  let finished = false
  const finish = (termination: StreamTermination) => {
    if (finished) return
    finished = true
    complete(bytes, termination)
  }
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          controller.close()
          finish('completed')
          return
        }
        bytes += next.value.byteLength
        controller.enqueue(next.value)
      } catch (error) {
        finish('failed')
        controller.error(error)
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason)
      } finally {
        finish('cancelled')
      }
    },
  })
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}
