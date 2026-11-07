import { describe, expect, it } from 'vitest'
import {
  createGiteaToken,
  deleteGiteaToken,
  findGiteaUser,
  GITEA_DEVICE_TOKEN_SCOPES,
  GiteaDeviceError,
  listGiteaTokens,
  updateGiteaUser,
} from '../../src/gitea-device.js'

const BASE = 'http://gitea.example.com:13300'
const SERVICE = 'service-token'

interface Call {
  url: string
  method: string
  authorization: string | undefined
  body: string | undefined
}

function fakeFetch(respond: (call: Call) => { status?: number; body?: unknown; raw?: string }): {
  fetchImpl: typeof fetch
  calls: Call[]
} {
  const calls: Call[] = []
  const fetchImpl = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = new Headers(init?.headers)
    const call: Call = {
      url,
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization') ?? undefined,
      body: typeof init?.body === 'string' ? init.body : undefined,
    }
    calls.push(call)
    const result = respond(call)
    const status = result.status ?? 200
    if (result.raw !== undefined)
      return new Response(result.raw, { status, headers: { 'content-type': 'text/html' } })
    return new Response(result.body === undefined ? '' : JSON.stringify(result.body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { fetchImpl, calls }
}

describe('findGiteaUser', () => {
  it('resolves the unique source_id != 0 user by login_name and filters local users', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: [
        { login: 'local', login_name: '1', source_id: 0 },
        { login: 'oidc-user', login_name: '1', source_id: 7 },
      ],
    }))
    const found = await findGiteaUser(BASE, SERVICE, '1', { fetchImpl })
    expect(found).toEqual({ username: 'oidc-user', loginName: '1', active: true, isAdmin: false })
    expect(calls[0]?.url).toContain('/api/v1/admin/users?login_name=1&limit=50')
    expect(calls[0]?.authorization).toBe('token ' + SERVICE)
  })

  it('PATCH user sends current login_name and never source_id', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      body: { login: 'oidc-user', login_name: '1', active: false, is_admin: true },
    }))
    const updated = await updateGiteaUser(
      BASE,
      SERVICE,
      'oidc-user',
      { active: false, admin: true, loginName: '1' },
      { fetchImpl },
    )
    expect(updated).toEqual({
      username: 'oidc-user',
      loginName: '1',
      active: false,
      isAdmin: true,
    })
    const body = JSON.parse(String(calls[0]?.body))
    expect(body).toEqual({ active: false, admin: true, login_name: '1' })
    expect(body).not.toHaveProperty('source_id')
  })

  it('maps last-admin 400 to a dedicated error', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 400, body: { message: 'denied' } }))
    await expect(
      updateGiteaUser(
        BASE,
        SERVICE,
        'admin',
        { active: true, admin: false, loginName: '1' },
        { fetchImpl },
      ),
    ).rejects.toMatchObject({ code: 'gitea_user_last_admin' })
  })

  it('returns null when no external user exists', async () => {
    const { fetchImpl } = fakeFetch(() => ({ body: [{ login: 'local', source_id: 0 }] }))
    expect(await findGiteaUser(BASE, SERVICE, '9', { fetchImpl })).toBeNull()
  })

  it('maps 401 to gitea_service_token_invalid and 500 to gitea_unreachable', async () => {
    const unauthorized = fakeFetch(() => ({ status: 401, body: {} }))
    await expect(
      findGiteaUser(BASE, SERVICE, '1', { fetchImpl: unauthorized.fetchImpl }),
    ).rejects.toMatchObject({ code: 'gitea_service_token_invalid' })
    const broken = fakeFetch(() => ({ status: 500, body: {} }))
    await expect(
      findGiteaUser(BASE, SERVICE, '1', { fetchImpl: broken.fetchImpl }),
    ).rejects.toMatchObject({ code: 'gitea_unreachable' })
  })
})

describe('token endpoints', () => {
  it('lists tokens across pages and uses Basic auth', async () => {
    const pageOne = Array.from({ length: 50 }, (_, index) => ({ id: index + 1, name: 't' + index }))
    const pageTwo = [{ id: 99, name: 'beecodeai-1' }]
    const { fetchImpl, calls } = fakeFetch((call) => ({
      body: call.url.includes('page=1') ? pageOne : pageTwo,
    }))
    const tokens = await listGiteaTokens(BASE, SERVICE, 'alice', { fetchImpl, stage: 'configure' })
    expect(tokens).toHaveLength(51)
    expect(calls.map((call) => call.url)).toEqual([
      BASE + '/api/v1/users/alice/tokens?page=1&limit=50',
      BASE + '/api/v1/users/alice/tokens?page=2&limit=50',
    ])
    expect(calls[0]?.authorization).toBe(
      'Basic ' + Buffer.from('beecodeai:' + SERVICE).toString('base64'),
    )
  })

  it('reads the new token secret from the sha1 field and posts the scopes', async () => {
    const { fetchImpl, calls } = fakeFetch(() => ({
      status: 201,
      body: { id: 5, sha1: 'secret-40', token_last_eight: 'cret-40' },
    }))
    const created = await createGiteaToken(
      BASE,
      SERVICE,
      'alice',
      'beecodeai-1',
      GITEA_DEVICE_TOKEN_SCOPES,
      {
        fetchImpl,
      },
    )
    expect(created.token).toBe('secret-40')
    expect(calls[0]?.method).toBe('POST')
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({
      name: 'beecodeai-1',
      scopes: ['all'],
    })
  })

  it('treats DELETE 404 as already gone and 5xx as stage-specific failure', async () => {
    const missing = fakeFetch(() => ({ status: 404 }))
    expect(
      await deleteGiteaToken(BASE, SERVICE, 'alice', 1, {
        fetchImpl: missing.fetchImpl,
        stage: 'clear',
      }),
    ).toBe(false)
    const broken = fakeFetch(() => ({ status: 500 }))
    await expect(
      deleteGiteaToken(BASE, SERVICE, 'alice', 1, { fetchImpl: broken.fetchImpl, stage: 'clear' }),
    ).rejects.toMatchObject({ code: 'gitea_token_revoke_failed' })
    await expect(
      deleteGiteaToken(BASE, SERVICE, 'alice', 1, {
        fetchImpl: broken.fetchImpl,
        stage: 'configure',
      }),
    ).rejects.toMatchObject({ code: 'gitea_token_create_failed' })
  })

  it('fails token creation on a missing sha1 secret', async () => {
    const { fetchImpl } = fakeFetch(() => ({ status: 201, body: { id: 5 } }))
    await expect(
      createGiteaToken(BASE, SERVICE, 'alice', 'beecodeai-1', GITEA_DEVICE_TOKEN_SCOPES, {
        fetchImpl,
      }),
    ).rejects.toBeInstanceOf(GiteaDeviceError)
  })

  it('maps a tokens 404 by stage and uses revoke wording for clear failures', async () => {
    const notFound = fakeFetch(() => ({ status: 404 }))
    await expect(
      listGiteaTokens(BASE, SERVICE, 'alice', {
        fetchImpl: notFound.fetchImpl,
        stage: 'configure',
      }),
    ).rejects.toMatchObject({ code: 'gitea_token_create_failed' })
    await expect(
      listGiteaTokens(BASE, SERVICE, 'alice', { fetchImpl: notFound.fetchImpl, stage: 'clear' }),
    ).rejects.toMatchObject({ code: 'gitea_user_not_found' })
    const broken = fakeFetch(() => ({ status: 500 }))
    await expect(
      listGiteaTokens(BASE, SERVICE, 'alice', { fetchImpl: broken.fetchImpl, stage: 'clear' }),
    ).rejects.toMatchObject({
      code: 'gitea_token_revoke_failed',
      message: expect.stringContaining('撤销'),
    })
    await expect(
      listGiteaTokens(BASE, SERVICE, 'alice', {
        fetchImpl: broken.fetchImpl,
        stage: 'configure',
      }),
    ).rejects.toMatchObject({
      code: 'gitea_token_create_failed',
      message: expect.stringContaining('创建'),
    })
  })
})
