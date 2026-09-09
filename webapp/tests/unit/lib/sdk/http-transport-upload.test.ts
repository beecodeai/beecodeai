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
    await vi.waitFor(() => expect(FakeXhr.latest?.onload).toBeDefined())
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
    await vi.waitFor(() => expect(FakeXhr.latest?.onload).toBeDefined())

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

  it('reports only Human Session invalidation codes from JSON POST', async () => {
    const onHumanSessionInvalid = vi.fn()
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
      onHumanSessionInvalid,
    })

    await expect(client.post('computer/list')).rejects.toMatchObject({ status: 401 })
    expect(onHumanSessionInvalid).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'AccountDisabled', status: 401 }),
      'current-session',
    )

    onHumanSessionInvalid.mockClear()
    await expect(
      client.post('auth/logout', {}, undefined, { token: 'captured-session' }),
    ).rejects.toMatchObject({
      status: 401,
    })
    expect(onHumanSessionInvalid).not.toHaveBeenCalled()
  })

  it.each([200, 400, 409])(
    'uses the business code for the same JSON error envelope at HTTP %s',
    async (status) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ code: 'AgentExists', message: 'already exists' }), {
          status,
        }),
      )
      const client = new HttpClient({
        baseUrl: 'https://server.test',
        logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
      })

      await expect(client.post('agent/create')).rejects.toMatchObject({
        code: 'AgentExists',
        message: 'already exists',
        status,
      })
    },
  )

  it.each([
    [
      'request',
      async (client: HttpClient) => client.request('computer/resource', new URLSearchParams()),
    ],
    [
      'postForm',
      async (client: HttpClient) => client.postForm('attachment/upload', new FormData()),
    ],
  ])('parses %s error envelopes and keeps non-session 401 local', async (_name, invoke) => {
    const onHumanSessionInvalid = vi.fn()
    const fetchMock = vi.spyOn(globalThis, 'fetch')
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'ComputerTokenInvalid', message: 'computer invalid' }), {
        status: 401,
      }),
    )
    const client = new HttpClient({
      baseUrl: 'https://server.test',
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
      credentialProvider: async () => 'current-session',
      onHumanSessionInvalid,
    })

    await expect(invoke(client)).rejects.toMatchObject({
      code: 'ComputerTokenInvalid',
      status: 401,
    })
    expect(onHumanSessionInvalid).not.toHaveBeenCalled()

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'HumanSessionInvalid', message: 'session invalid' }), {
        status: 401,
      }),
    )
    await expect(invoke(client)).rejects.toMatchObject({
      code: 'HumanSessionInvalid',
      status: 401,
    })
    expect(onHumanSessionInvalid).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'HumanSessionInvalid', status: 401 }),
      'current-session',
    )

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'AccountDisabled', message: 'disabled' }), {
        status: 401,
      }),
    )
    await expect(invoke(client)).rejects.toMatchObject({
      code: 'AccountDisabled',
      status: 401,
    })
    expect(onHumanSessionInvalid).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'AccountDisabled', status: 401 }),
      'current-session',
    )
  })

  it('reports Human Session invalidation from progress XHR and ignores downstream 401', async () => {
    globalThis.XMLHttpRequest = FakeXhr as never
    const onHumanSessionInvalid = vi.fn()
    const client = new HttpClient({
      baseUrl: 'https://server.test',
      logger: { trace() {}, debug() {}, info() {}, warn() {}, error() {} },
      credentialProvider: async () => 'current-session',
      onHumanSessionInvalid,
    })

    const first = client.postFormWithProgress('attachment/upload', new FormData(), () => undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(FakeXhr.latest?.onload).toBeDefined()
    FakeXhr.latest!.status = 401
    FakeXhr.latest!.responseText = JSON.stringify({
      code: 'ComputerTokenInvalid',
      message: 'computer invalid',
    })
    FakeXhr.latest!.onload?.()
    await expect(first).rejects.toMatchObject({ code: 'ComputerTokenInvalid', status: 401 })
    expect(onHumanSessionInvalid).not.toHaveBeenCalled()

    const second = client.postFormWithProgress('attachment/upload', new FormData(), () => undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(FakeXhr.latest?.onload).toBeDefined()
    FakeXhr.latest!.status = 401
    FakeXhr.latest!.responseText = JSON.stringify({
      code: 'AccountDisabled',
      message: 'disabled',
    })
    FakeXhr.latest!.onload?.()
    await expect(second).rejects.toMatchObject({ code: 'AccountDisabled', status: 401 })
    expect(onHumanSessionInvalid).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'AccountDisabled', status: 401 }),
      'current-session',
    )

    const third = client.postFormWithProgress('attachment/upload', new FormData(), () => undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(FakeXhr.latest?.onload).toBeDefined()
    FakeXhr.latest!.status = 401
    FakeXhr.latest!.responseText = JSON.stringify({
      code: 'HumanSessionInvalid',
      message: 'session invalid',
    })
    FakeXhr.latest!.onload?.()
    await expect(third).rejects.toMatchObject({ code: 'HumanSessionInvalid', status: 401 })
    expect(onHumanSessionInvalid).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'HumanSessionInvalid', status: 401 }),
      'current-session',
    )
  })
})
