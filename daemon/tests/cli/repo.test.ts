import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const repoResponse = {
  id: 29,
  name: 'scratch',
  repoType: 'empty',
  gitUrl: null,
  localPath: null,
  branch: null,
  subdirectory: null,
}

describe('repo CLI', () => {
  it('creates an empty repository without Git or local path fields', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'create', '--name', 'scratch', '--repo-type', 'empty'],
      repoResponse,
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe('https://server.example.test/control/api/repo/create')
    expect(requests[0].body).toEqual({ name: 'scratch', repoType: 'empty', branch: 'main' })
  })

  it('does not expose repository type changes on update', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'update', '--id', '29', '--repo-type', 'local_path'],
      repoResponse,
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("unknown option '--repo-type'")
    expect(requests).toEqual([])
  })

  it('renders the canonical localPath field in repository details', async () => {
    const { result } = await runWithJsonResponse(['repo', 'get', '--id', '29'], {
      ...repoResponse,
      repoType: 'local_path',
      localPath: 'C:\\work\\repo',
    })

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded.localPath).toBe('C:\\work\\repo')
  })

  it('updates owner and clears it', async () => {
    const set = await runWithJsonResponse(
      ['repo', 'update', '--id', '29', '--owner-user-id', '7'],
      {
        ...repoResponse,
        ownerUserId: 7,
        owner: { userId: 7, displayName: 'Boss', status: 'active' },
      },
    )
    expect(set.result.exitCode).toBe(0)
    expect(set.requests[0].body).toEqual({ id: 29, ownerUserId: 7 })

    const clear = await runWithJsonResponse(['repo', 'update', '--id', '29', '--clear-owner'], {
      ...repoResponse,
      ownerUserId: null,
      owner: null,
    })
    expect(clear.result.exitCode).toBe(0)
    expect(clear.requests[0].body).toEqual({ id: 29, ownerUserId: null })
  })

  it('rejects conflicting owner flags', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'update', '--id', '29', '--owner-user-id', '7', '--clear-owner'],
      repoResponse,
    )
    expect(result.exitCode).toBe(1)
    expect(requests).toEqual([])
  })

  it('adds a human member with an explicit role', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'add-member', '--repo-id', '29', '--user-id', '7', '--role', 'maintainer'],
      { repoId: 29, userId: 7, role: 'maintainer' },
    )
    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe('https://server.example.test/control/api/repo/addMember')
    expect(requests[0].body).toEqual({ repoId: 29, userId: 7, role: 'maintainer' })
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded.role).toBe('maintainer')
  })

  it('removes a human member by default role', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'add-member', '--repo-id', '29', '--user-id', '7'],
      { repoId: 29, userId: 7, role: 'member' },
    )
    expect(result.exitCode).toBe(0)
    expect(requests[0].body).toEqual({ repoId: 29, userId: 7, role: 'member' })
  })

  it('adds and removes an agent member', async () => {
    const add = await runWithJsonResponse(
      ['repo', 'add-agent', '--repo-id', '29', '--agent-id', '53'],
      { repoId: 29, agentId: 53, added: true },
    )
    expect(add.result.exitCode).toBe(0)
    expect(add.requests[0].request.url).toBe(
      'https://server.example.test/control/api/repo/addAgent',
    )
    expect(add.requests[0].body).toEqual({ repoId: 29, agentId: 53 })

    const remove = await runWithJsonResponse(
      ['repo', 'remove-agent', '--repo-id', '29', '--agent-id', '53'],
      { repoId: 29, agentId: 53, removed: true },
    )
    expect(remove.result.exitCode).toBe(0)
    expect(remove.requests[0].body).toEqual({ repoId: 29, agentId: 53 })
  })

  it('renders owner, members, and agent sections in details', async () => {
    const { result } = await runWithJsonResponse(['repo', 'get', '--id', '29'], {
      ...repoResponse,
      ownerUserId: 7,
      owner: { userId: 7, displayName: 'Boss', status: 'active' },
      members: [{ userId: 7, role: 'maintainer', displayName: 'Boss', status: 'active' }],
      agents: [{ agentId: 53, name: 'Worker One', computerId: 1, status: 'active' }],
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('Boss')
    expect(result.stdout).toContain('maintainer')
    expect(result.stdout).toContain('Worker One')
  })
})
