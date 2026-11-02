import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { runWithJsonResponse, runWithRoutedResponses } from './run-cli-test-helpers'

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
    })
  })

  it('passes an explicit branch for external git', async () => {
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
        '--branch',
        'develop',
      ],
      repoResponse,
    )
    expect(result.exitCode).toBe(0)
    expect(requests[0].body).toMatchObject({ branch: 'develop' })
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

  it('documents empty in repo create type help', async () => {
    const { result } = await runWithJsonResponse(['repo', 'create', '--help'], repoResponse)
    expect(result.exitCode).toBe(0)
    // Commander 会按终端宽度折行：分别断言类型串与 empty，避免依赖换行位置。
    expect(result.stdout).toContain('git | builtin_gitea | local_path |')
    expect(result.stdout).toContain('empty')
  })

  it('passes builtin_gitea through the repo type whitelist', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'create', '--team-id', '3', '--name', 'scratch', '--repo-type', 'builtin_gitea'],
      { ...repoResponse, repoType: 'builtin_gitea' },
    )
    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].body).toMatchObject({
      teamId: 3,
      name: 'scratch',
      repoType: 'builtin_gitea',
    })
    expect(requests[0].body).not.toHaveProperty('branch')
  })

  it('rejects an explicit branch for builtin_gitea', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'repo',
        'create',
        '--team-id',
        '3',
        '--name',
        'scratch',
        '--repo-type',
        'builtin_gitea',
        '--branch',
        'main',
      ],
      repoResponse,
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('内置 Gitea 的分支由 Gitea 仓库决定')
    expect(requests).toEqual([])
  })

  it('names builtin_gitea in the invalid repo type error', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['repo', 'create', '--team-id', '3', '--name', 'scratch', '--repo-type', 'bogus'],
      repoResponse,
    )
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('builtin_gitea')
    expect(requests).toEqual([])
  })

  it('rejects empty repo use before calling the daemon', async () => {
    const { result, requests } = await runWithJsonResponse(['repo', 'use', '--id', '29'], {
      ...repoResponse,
      repoType: 'empty',
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('没有可读取的代码')
    expect(requests).toHaveLength(1)
  })

  it('outputs the same object with hint for TOON and --json on repo use', async () => {
    const repoUseResponse = {
      repoId: 29,
      path: '/workdir/tasks/1019/referenced-repos/29',
    }
    const route = (request: Request) =>
      request.url.includes('/repo/get') ? repoResponse : repoUseResponse

    const toon = await runWithRoutedResponses(['repo', 'use', '--id', '29'], route)
    const json = await runWithRoutedResponses(['--json', 'repo', 'use', '--id', '29'], route)

    expect(toon.result.exitCode).toBe(0)
    expect(json.result.exitCode).toBe(0)
    const view = decode(toon.result.stdout.trim())
    expect(view).toEqual(JSON.parse(json.result.stdout))
    expect(view).toMatchObject({
      ...repoUseResponse,
      hint: '直接读取上面的路径；只读引用，需修改请在对应代码库创建独立任务。',
    })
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
