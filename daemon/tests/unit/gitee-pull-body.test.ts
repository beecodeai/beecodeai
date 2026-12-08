import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readGiteePullBody, resolveGiteeToken } from '../../src/services/gitee-pull-body'
import type { ResolvedPullRequestUrl } from '../../src/services/pull-request-adapter-types'

const ref: ResolvedPullRequestUrl = {
  platform: 'gitee',
  host: 'gitee.com',
  repositoryPath: 'acme/mobile',
  number: 42,
  canonicalUrl: 'https://gitee.com/acme/mobile/pulls/42',
}

const roots: string[] = []

function makeHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'gitee-body-'))
  roots.push(root)
  return root
}

function writeMcporter(home: string, config: unknown): void {
  const dir = join(home, '.mcporter')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'mcporter.json'), JSON.stringify(config))
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

describe('Gitee description read-back', () => {
  it('prefers GITEE_TOKEN over the mcporter config', async () => {
    const home = makeHome()
    writeMcporter(home, {
      mcpServers: {
        gitee: {
          baseUrl: 'https://api.gitee.com/mcp',
          headers: { Authorization: 'Bearer config-token' },
        },
      },
    })
    await expect(resolveGiteeToken({ HOME: home, GITEE_TOKEN: 'env-token' }, home)).resolves.toBe(
      'env-token',
    )
  })

  it('reuses the gitee bearer token from the mcporter config', async () => {
    const home = makeHome()
    writeMcporter(home, {
      mcpServers: {
        gitee: {
          baseUrl: 'https://api.gitee.com/mcp',
          headers: { Authorization: 'Bearer config-token' },
        },
      },
    })
    await expect(resolveGiteeToken({ HOME: home }, home)).resolves.toBe('config-token')
  })

  it('expands an environment reference in the server header', async () => {
    const home = makeHome()
    writeMcporter(home, {
      mcpServers: {
        gitee: {
          baseUrl: 'https://api.gitee.com/mcp',
          // biome-ignore lint/suspicious/noTemplateCurlyInString: fixture for env expansion
          headers: { Authorization: 'Bearer ${GITEE_PAT}' },
        },
      },
    })
    await expect(resolveGiteeToken({ HOME: home, GITEE_PAT: 'expanded' }, home)).resolves.toBe(
      'expanded',
    )
  })

  it('ignores mcporter servers that are not Gitee', async () => {
    const home = makeHome()
    writeMcporter(home, {
      mcpServers: {
        other: {
          baseUrl: 'https://api.example.com/mcp',
          headers: { Authorization: 'Bearer other-token' },
        },
      },
    })
    await expect(resolveGiteeToken({ HOME: home }, home)).resolves.toBeNull()
  })

  it('returns the description from the official REST API', async () => {
    const home = makeHome()
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ body: 'Gitee body' }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const result = await readGiteePullBody(ref, {
      cwd: home,
      environment: { HOME: home, GITEE_TOKEN: 'token' },
    })
    expect(result).toEqual({ status: 'available', text: 'Gitee body' })
    expect(fetchMock).toHaveBeenCalledWith(
      'https://gitee.com/api/v5/repos/acme/mobile/pulls/42',
      expect.objectContaining({
        headers: { Authorization: 'Bearer token', Accept: 'application/json' },
      }),
    )
  })

  it('reports a missing token without calling the API', async () => {
    const home = makeHome()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = await readGiteePullBody(ref, { cwd: home, environment: { HOME: home } })
    expect(result).toMatchObject({ status: 'unavailable', reason: 'unauthenticated' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('classifies HTTP 401 as unauthenticated', async () => {
    const home = makeHome()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    )
    const result = await readGiteePullBody(ref, {
      cwd: home,
      environment: { HOME: home, GITEE_TOKEN: 'token' },
    })
    expect(result).toMatchObject({ status: 'unavailable', reason: 'unauthenticated' })
  })

  it('rejects a response without a description field', async () => {
    const home = makeHome()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    )
    const result = await readGiteePullBody(ref, {
      cwd: home,
      environment: { HOME: home, GITEE_TOKEN: 'token' },
    })
    expect(result).toMatchObject({ status: 'unavailable', reason: 'invalid_output' })
  })

  it('classifies a transport timeout', async () => {
    const home = makeHome()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        const error = new Error('timed out')
        error.name = 'TimeoutError'
        throw error
      }),
    )
    const result = await readGiteePullBody(ref, {
      cwd: home,
      environment: { HOME: home, GITEE_TOKEN: 'token' },
    })
    expect(result).toMatchObject({ status: 'unavailable', reason: 'timeout' })
  })
})
