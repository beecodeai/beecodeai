import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

const repoResponse = {
  id: 29,
  teamId: 3,
  teamName: 'beecodeai',
  name: 'scratch',
  repoType: 'git',
  gitUrl: 'https://example.test/scratch.git',
  localPath: null,
  branch: null,
  subdirectory: null,
}

describe('repo CLI', () => {
  it('creates a git repository with its Git URL', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'repo',
        'create',
        '--team-id',
        '3',
        '--name',
        'scratch',
        '--repo-type',
        'git',
        '--git-url',
        'https://example.test/scratch.git',
      ],
      repoResponse,
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe('https://server.example.test/control/api/repo/create')
    expect(requests[0].body).toEqual({
      teamId: 3,
      name: 'scratch',
      repoType: 'git',
      gitUrl: 'https://example.test/scratch.git',
      branch: 'main',
    })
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

  it('moves repository to another team', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'update', '--id', '29', '--team-id', '7'],
      { ...repoResponse, teamId: 7, teamName: 'sample-team-3' },
    )
    expect(result.exitCode).toBe(0)
    expect(requests[0].body).toEqual({ id: 29, teamId: 7 })
  })

  it('renders team ownership in details', async () => {
    const { result } = await runWithJsonResponse(['repo', 'get', '--id', '29'], repoResponse)
    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded.teamId).toBe(3)
    expect(decoded.teamName).toBe('beecodeai')
  })
})
