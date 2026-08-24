export class ResponseLifecycle {
  private readonly callbacks: Array<() => void> = []

  defer = (callback: () => void): void => {
    this.callbacks.push(callback)
  }

  wrap(response: Response): Response {
    if (this.callbacks.length === 0) return response
    const body = response.body
    if (!body) {
      this.finish()
      return response
    }

    const reader = body.getReader()
    const lifecycle = this
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await reader.read()
          if (!next.done) {
            controller.enqueue(next.value)
            return
          }
          controller.close()
          lifecycle.finish()
        } catch (error) {
          controller.error(error)
          lifecycle.finish()
        }
      },
      async cancel(reason) {
        try {
          await reader.cancel(reason)
        } finally {
          lifecycle.finish()
        }
      },
    })
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
  }

  private finish(): void {
    const callbacks = this.callbacks.splice(0)
    for (const callback of callbacks) callback()
  }
}
