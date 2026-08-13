import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SdkError } from '@/lib/sdk/errors.js'
import { HttpClient } from '@/lib/sdk/http-transport.js'

class FakeXhr {
  static latest: FakeXhr | undefined
  timeout = 0
  status = 0
  responseText = ''
  upload: { onprogress?: (event: ProgressEvent) => void } = {}
  onerror?: () => void
  ontimeout?: () => void
  onload?: () => void
  open = vi.fn()
  setRequestHeader = vi.fn()
  send = vi.fn()

  constructor() {
    FakeXhr.latest = this
  }
}

describe('HttpClient upload progress transport', () => {
  const original = globalThis.XMLHttpRequest

  afterEach(() => {
    globalThis.XMLHttpRequest = original
  })

  it('sets the 10-minute XHR timeout and reports a stable Timeout error', async () => {
    globalThis.XMLHttpRequest = FakeXhr as never
    const client = new HttpClient({
      baseUrl: 'https://server.test',
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
    })
    const pending = client.postFormWithProgress(
      'attachment/upload',
      new FormData(),
      () => undefined,
    )
    const xhr = FakeXhr.latest!

    expect(xhr.timeout).toBe(600_000)
    xhr.ontimeout?.()
    await expect(pending).rejects.toMatchObject<SdkError>({ code: 'Timeout', status: 408 })
  })
})
