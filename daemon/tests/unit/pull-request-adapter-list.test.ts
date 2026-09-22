import { describe, expect, it, vi } from 'vitest'
import {
  createPullRequestAdapterRegistry,
  type PullRequestAdapterDependencies,
  type PullRequestCommand,
  type PullRequestCommandResult,
  PullRequestUnsupportedFilterError,
} from '../../src/services/pull-request-adapters'

function ok(stdout: string): PullRequestCommandResult {
  return { succeeded: true, exit_code: 0, raw_stdout: stdout, stdout, stderr: '', diagnostic: null }
}

function adapter(
  platform: 'github' | 'gitlab' | 'gitea' | 'gitee',
  command: PullRequestCommand,
  deps: Partial<PullRequestAdapterDependencies> = {},
) {
  const resolved = createPullRequestAdapterRegistry({ command, ...deps }).resolvePlatform(platform)
  if (!resolved) throw new Error(`missing adapter ${platform}`)
  return resolved
}

describe('pull request adapter list', () => {
  it('lists GitHub pull requests and normalizes search-qualified dates', async () => {
    const calls: string[][] = []
    const command: PullRequestCommand = async (_tool, args) => {
      calls.push(args)
      return ok(
        JSON.stringify([
          {
            number: 42,
            title: 'Add feature',
            state: 'OPEN',
            isDraft: false,
            author: { login: 'octocat' },
            headRefName: 'feature',
            baseRefName: 'main',
            updatedAt: '2026-09-22T15:59:49Z',
            url: 'https://github.com/acme/repo/pull/42',
          },
          {
            number: 41,
            title: 'Fix bug',
            state: 'MERGED',
            isDraft: true,
            author: null,
            headRefName: 'fix',
            baseRefName: 'main',
            updatedAt: '2026-09-21T15:59:49Z',
            url: 'https://github.com/acme/repo/pull/41',
          },
        ]),
      )
    }
    const result = await adapter('github', command).list({
      host: 'github.com',
      repositoryPath: 'acme/repo',
      state: 'open',
      author: 'octocat',
      base: 'main',
      labels: ['bug', 'p1'],
      createdAfter: '2026-09-01',
      updatedBefore: '2026-09-23T00:00:00Z',
      limit: 2,
    })
    expect(calls[0]).toEqual([
      'pr',
      'list',
      '-R',
      'github.com/acme/repo',
      '--state',
      'open',
      '--limit',
      '2',
      '--json',
      'number,title,state,isDraft,author,headRefName,baseRefName,updatedAt,url',
      '--author',
      'octocat',
      '--base',
      'main',
      '--label',
      'bug',
      '--label',
      'p1',
      '--search',
      'created:>=2026-09-01T00:00:00Z updated:<=2026-09-23T00:00:00Z',
    ])
    expect(result).toEqual({
      hasMore: true,
      items: [
        {
          number: 42,
          canonicalUrl: 'https://github.com/acme/repo/pull/42',
          title: 'Add feature',
          state: 'open',
          isDraft: false,
          author: 'octocat',
          headLabel: 'feature',
          baseLabel: 'main',
          updatedAt: Date.parse('2026-09-22T15:59:49Z'),
        },
        {
          number: 41,
          canonicalUrl: 'https://github.com/acme/repo/pull/41',
          title: 'Fix bug',
          state: 'merged',
          isDraft: true,
          author: null,
          headLabel: 'fix',
          baseLabel: 'main',
          updatedAt: Date.parse('2026-09-21T15:59:49Z'),
        },
      ],
    })
  })

  it('reports hasMore=false when GitHub returns fewer rows than the limit', async () => {
    const command: PullRequestCommand = async () => ok('[]')
    const result = await adapter('github', command).list({
      host: 'github.com',
      repositoryPath: 'acme/repo',
      state: 'closed',
      limit: 30,
    })
    expect(result).toEqual({ items: [], hasMore: false })
  })

  it('lists GitLab merge requests with state flags and normalized timestamps', async () => {
    const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = []
    const command: PullRequestCommand = async (_tool, args, options) => {
      calls.push({ args, env: options?.env })
      return ok(
        JSON.stringify([
          {
            iid: 7,
            title: 'Add feature',
            state: 'opened',
            draft: false,
            author: { username: 'dev', name: 'Dev' },
            source_branch: 'feature',
            target_branch: 'main',
            updated_at: '2026-09-22T15:59:49.000Z',
            web_url: 'https://gitlab.example.test/acme/repo/-/merge_requests/7',
          },
          {
            iid: 6,
            title: 'Locked',
            state: 'locked',
            draft: true,
            author: { username: 'dev' },
            source_branch: 'fix',
            target_branch: 'main',
            updated_at: '2026-09-21T15:59:49.000Z',
            web_url: 'https://gitlab.example.test/acme/repo/-/merge_requests/6',
          },
        ]),
      )
    }
    const result = await adapter('gitlab', command).list({
      host: 'gitlab.example.test',
      repositoryPath: 'acme/repo',
      state: 'closed',
      author: 'dev',
      base: 'main',
      labels: ['bug'],
      createdAfter: '2026-09-01',
      limit: 2,
    })
    expect(calls[0]?.args).toEqual([
      'mr',
      'list',
      '--repo',
      'acme/repo',
      '--output',
      'json',
      '--per-page',
      '2',
      '--closed',
      '--author',
      'dev',
      '--target-branch',
      'main',
      '--label',
      'bug',
      '--created-after',
      '2026-09-01T00:00:00Z',
    ])
    expect(calls[0]?.env?.GITLAB_HOST).toBe('gitlab.example.test')
    expect(result.items[0]).toMatchObject({ number: 7, state: 'open', author: 'dev' })
    expect(result.items[1]).toMatchObject({ number: 6, state: 'open', isDraft: true })
    expect(result.hasMore).toBe(true)
  })

  it('lists Gitea pull requests through tea api with draft/merged fields', async () => {
    const calls: Array<{ args: string[]; cwd?: string }> = []
    const command: PullRequestCommand = async (tool, args, options) => {
      calls.push({ args: [tool, ...args], cwd: options?.cwd })
      return ok(
        JSON.stringify([
          {
            number: 2,
            title: 'WIP: draft',
            state: 'closed',
            draft: true,
            merged: true,
            user: { login: 'admin' },
            head: { ref: 'feature' },
            base: { ref: 'main' },
            updated_at: '2026-09-22T15:59:49Z',
            html_url: 'http://gitea.example.test:13300/acme/repo/pulls/2',
          },
        ]),
      )
    }
    const list = adapter('gitea', command, {
      teaLogin: async () => 'gitea-login',
      teaCwd: async () => '/repo',
    }).list({
      host: 'gitea.example.test:13300',
      repositoryPath: 'acme/repo',
      state: 'open',
      author: 'admin',
      base: 'main',
      limit: 1,
    })
    const result = await list
    expect(calls[0]?.args).toEqual([
      'tea',
      'api',
      '--include',
      '--login',
      'gitea-login',
      '/repos/acme/repo/pulls?state=open&limit=1&poster=admin&base_branch=main',
    ])
    expect(calls[0]?.cwd).toBe('/repo')
    expect(result.items[0]).toEqual({
      number: 2,
      canonicalUrl: 'http://gitea.example.test:13300/acme/repo/pulls/2',
      title: 'WIP: draft',
      state: 'merged',
      isDraft: true,
      author: 'admin',
      headLabel: 'feature',
      baseLabel: 'main',
      updatedAt: Date.parse('2026-09-22T15:59:49Z'),
    })
  })

  it('lists Gitee pull requests through mcporter and maps updated-after to since', async () => {
    const calls: string[][] = []
    const command: PullRequestCommand = async (tool, args) => {
      calls.push([tool, ...args])
      return ok(
        JSON.stringify([
          {
            number: 307,
            title: 'Optimize',
            state: 'merged',
            draft: false,
            user: { login: 'dev' },
            head: { label: '3.0', ref: '3.0' },
            base: { label: '3.0', ref: '3.0' },
            updated_at: '2024-05-11T12:38:01+08:00',
            html_url: 'https://gitee.com/acme/repo/pulls/307',
          },
        ]),
      )
    }
    const result = await adapter('gitee', command).list({
      host: 'gitee.com',
      repositoryPath: 'acme/repo',
      state: 'all',
      author: 'dev',
      base: '3.0',
      labels: ['bug', 'performance'],
      updatedAfter: '2024-01-01',
      limit: 1,
    })
    const args = calls[0] ?? []
    expect(args.slice(0, 2)).toEqual(['mcporter', 'call'])
    expect(args[2]).toBe('gitee.list_repo_pulls')
    expect(JSON.parse(args[args.indexOf('--args') + 1] ?? '{}')).toEqual({
      owner: 'acme',
      repo: 'repo',
      state: 'all',
      per_page: 1,
      author: 'dev',
      base: '3.0',
      labels: 'bug,performance',
      since: '2024-01-01T00:00:00Z',
    })
    expect(result.items[0]).toMatchObject({ number: 307, state: 'merged', author: 'dev' })
  })
})

describe('pull request list unsupported filters', () => {
  it('rejects Gitea state=merged before running any command', async () => {
    const command = vi.fn<PullRequestCommand>(async () => ok('[]'))
    const list = adapter('gitea', command, {
      teaLogin: async () => 'gitea-login',
      teaCwd: async () => '/repo',
    }).list({
      host: 'gitea.example.test:13300',
      repositoryPath: 'acme/repo',
      state: 'merged',
      limit: 30,
    })
    await expect(list).rejects.toBeInstanceOf(PullRequestUnsupportedFilterError)
    await expect(
      adapter('gitea', command, {
        teaLogin: async () => 'gitea-login',
        teaCwd: async () => '/repo',
      }).list({
        host: 'gitea.example.test:13300',
        repositoryPath: 'acme/repo',
        state: 'merged',
        limit: 30,
      }),
    ).rejects.toMatchObject({ filters: ['state=merged'] })
    expect(command).not.toHaveBeenCalled()
  })

  it('reports every unsupported Gitea filter in one error', async () => {
    const command = vi.fn<PullRequestCommand>(async () => ok('[]'))
    await expect(
      adapter('gitea', command, {
        teaLogin: async () => 'gitea-login',
        teaCwd: async () => '/repo',
      }).list({
        host: 'gitea.example.test:13300',
        repositoryPath: 'acme/repo',
        state: 'open',
        labels: ['bug'],
        createdAfter: '2026-09-01',
        updatedBefore: '2026-09-23',
        limit: 30,
      }),
    ).rejects.toMatchObject({ filters: ['label', 'created-after', 'updated-before'] })
    expect(command).not.toHaveBeenCalled()
  })

  it('rejects GitLab updated-* and Gitee created-* filters', async () => {
    const command = vi.fn<PullRequestCommand>(async () => ok('[]'))
    await expect(
      adapter('gitlab', command).list({
        host: 'gitlab.example.test',
        repositoryPath: 'acme/repo',
        state: 'open',
        updatedAfter: '2026-09-01',
        limit: 30,
      }),
    ).rejects.toMatchObject({ filters: ['updated-after'] })
    await expect(
      adapter('gitee', command).list({
        host: 'gitee.com',
        repositoryPath: 'acme/repo',
        state: 'open',
        createdBefore: '2026-09-01',
        limit: 30,
      }),
    ).rejects.toMatchObject({ filters: ['created-before'] })
    expect(command).not.toHaveBeenCalled()
  })
})
