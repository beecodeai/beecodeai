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
    expect(result.stdout).toContain('C:\\work\\repo')
  })
})
