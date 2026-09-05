import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
  abort = vi.fn()

  constructor() {
    FakeXhr.latest = this
  }
}

describe('HttpClient upload progress transport', () => {
  const original = globalThis.XMLHttpRequest

  beforeEach(() => {
    FakeXhr.latest = undefined
  })

  afterEach(() => {
    globalThis.XMLHttpRequest = original
    vi.restoreAllMocks()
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
    await vi.waitFor(() => expect(FakeXhr.latest).toBeDefined())
    const xhr = FakeXhr.latest!

    expect(xhr.timeout).toBe(600_000)
    xhr.ontimeout?.()
    await expect(pending).rejects.toMatchObject<SdkError>({ code: 'Timeout', status: 408 })
  })

  it('adds the same Bearer credential to GET, JSON, FormData, and progress XHR', async () => {
    globalThis.XMLHttpRequest = FakeXhr as never
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    const client = new HttpClient({
      baseUrl: 'https://server.test',
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
      credentialProvider: async () => 'human-token',
    })

    await client.request('server/health', new URLSearchParams())
    await client.post('auth/me')
    await client.postForm('attachment/upload', new FormData())
    const progress = client.postFormWithProgress(
      'attachment/upload',
      new FormData(),
      () => undefined,
    )
    await vi.waitFor(() => expect(FakeXhr.latest).toBeDefined())

    for (const call of fetchMock.mock.calls) {
      expect(new Headers(call[1]?.headers).get('Authorization')).toBe('Bearer human-token')
    }
    const xhr = FakeXhr.latest!
    expect(xhr.setRequestHeader).toHaveBeenCalledWith('Authorization', 'Bearer human-token')
    xhr.status = 200
    xhr.responseText = JSON.stringify({ ok: true })
    xhr.onload?.()
    await expect(progress).resolves.toEqual({ ok: true })
  })

  it('reports 401 only when the rejected request used the current session credential', async () => {
    const onUnauthorized = vi.fn()
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ code: 'AccountDisabled', message: 'disabled' }), {
          status: 401,
        }),
    )
    const client = new HttpClient({
      baseUrl: 'https://server.test',
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
      credentialProvider: async () => 'current-session',
      onUnauthorized,
    })

    await expect(client.post('computer/list')).rejects.toMatchObject({ status: 401 })
    expect(onUnauthorized).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'AccountDisabled', status: 401 }),
      'current-session',
    )

    onUnauthorized.mockClear()
    await expect(
      client.post('auth/logout', {}, undefined, { token: 'captured-session' }),
    ).rejects.toMatchObject({
      status: 401,
    })
    expect(onUnauthorized).not.toHaveBeenCalled()
  })
})
