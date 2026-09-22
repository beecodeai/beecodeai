import { describe, expect, it } from 'vitest'
import { PullRequestCommandError } from '../../src/services/pull-request-adapter-types'
import { parseGitRemote, resolveCreateTarget } from '../../src/services/pull-request-create-target'
import {
  normalizeHostname,
  parseGhHosts,
  parseGlabHosts,
  parseTeaHosts,
  selectPlatform,
} from '../../src/services/pull-request-platform'

const noHosts = { github: [], gitlab: [], gitea: [] }

describe('pull request platform resolution', () => {
  it('normalizes hostnames and ignores ports', () => {
    expect(normalizeHostname('GitHub.COM:443')).toBe('github.com')
    expect(normalizeHostname(' example.example.test:13300 ')).toBe('example.example.test')
  })

  it('resolves known public hosts without any CLI login', () => {
    expect(selectPlatform('github.com', noHosts)).toEqual({
      kind: 'resolved',
      platform: 'github',
      host: 'github.com',
    })
    expect(selectPlatform('gitlab.com', noHosts)).toEqual({
      kind: 'resolved',
      platform: 'gitlab',
      host: 'gitlab.com',
    })
    expect(selectPlatform('gitee.com', noHosts)).toEqual({
      kind: 'resolved',
      platform: 'gitee',
      host: 'gitee.com',
    })
  })

  it('matches a self-hosted host by hostname and returns the login HTTP host', () => {
    expect(
      selectPlatform('example.example.test:13322', {
        github: [],
        gitlab: [],
        gitea: ['example.example.test:13300'],
      }),
    ).toEqual({ kind: 'resolved', platform: 'gitea', host: 'example.example.test:13300' })
  })

  it('reports unknown and ambiguous hosts instead of guessing', () => {
    expect(selectPlatform('unknown.example.test', noHosts)).toEqual({ kind: 'unknown' })
    expect(
      selectPlatform('shared.example.test', {
        github: ['shared.example.test'],
        gitlab: ['shared.example.test'],
        gitea: [],
      }),
    ).toEqual({ kind: 'ambiguous', platforms: ['github', 'gitlab'] })
  })

  it('parses each CLI login store into hosts', () => {
    expect(parseGhHosts('github.com:\n  user: x\n')).toEqual(['github.com'])
    expect(
      parseGlabHosts('host: gitlab.com\nhosts:\n  gitlab.example.test:\n    token: x\n'),
    ).toEqual(['gitlab.example.test', 'gitlab.com'])
    expect(
      parseTeaHosts('logins:\n  - name: a\n    url: http://gitea.example.test:3000/\n'),
    ).toEqual(['gitea.example.test:3000'])
    expect(parseGhHosts('{ not yaml')).toEqual([])
  })
})

describe('parseGitRemote', () => {
  it.each([
    ['git@github.com:acme/repo.git', 'github.com', 'acme/repo'],
    ['https://github.com/acme/repo.git', 'github.com', 'acme/repo'],
    [
      'https://gitlab.example.test:8443/group/sub/repo.git',
      'gitlab.example.test:8443',
      'group/sub/repo',
    ],
    [
      'ssh://git@example.example.test:13322/admin/test-repo.git',
      'example.example.test:13322',
      'admin/test-repo',
    ],
  ])('parses %s', (remote, host, repositoryPath) => {
    expect(parseGitRemote(remote)).toEqual({ host, repositoryPath })
  })

  it('rejects values without an owner/repo path', () => {
    expect(parseGitRemote('')).toBeNull()
    expect(parseGitRemote('not a url')).toBeNull()
    expect(parseGitRemote('https://github.com/acme.git')).toBeNull()
  })
})

describe('resolveCreateTarget', () => {
  it('resolves remote, head, base and platform from the workdir', async () => {
    const target = await resolveCreateTarget(
      '/work',
      {},
      {
        readRemote: async () => 'git@github.com:acme/repo.git',
        readHead: async () => 'feature/x',
        readBase: async () => 'main',
        resolvePlatform: async () => ({ platform: 'github', host: 'github.com' }),
      },
    )
    expect(target).toEqual({
      host: 'github.com',
      repositoryPath: 'acme/repo',
      platform: 'github',
      head: 'feature/x',
      base: 'main',
    })
  })

  it('lets explicit --head/--base overrides skip git reads', async () => {
    let headReads = 0
    const target = await resolveCreateTarget(
      '/work',
      { head: 'given-head', base: 'given-base' },
      {
        readRemote: async () => 'git@github.com:acme/repo.git',
        readHead: async () => {
          headReads += 1
          return 'feature'
        },
        readBase: async () => {
          throw new Error('base should not be read')
        },
        resolvePlatform: async () => ({ platform: 'github', host: 'github.com' }),
      },
    )
    expect(headReads).toBe(0)
    expect(target).toMatchObject({ head: 'given-head', base: 'given-base' })
  })

  it('uses the login HTTP host for a self-hosted remote whose SSH port differs', async () => {
    const target = await resolveCreateTarget(
      '/work',
      {},
      {
        readRemote: async () => 'ssh://git@example.example.test:13322/admin/test-repo.git',
        readHead: async () => 'feature',
        readBase: async () => 'main',
        resolvePlatform: async () => ({ platform: 'gitea', host: 'example.example.test:13300' }),
      },
    )
    expect(target).toEqual({
      host: 'example.example.test:13300',
      repositoryPath: 'admin/test-repo',
      platform: 'gitea',
      head: 'feature',
      base: 'main',
    })
  })

  it('fails clearly when the remote, source branch or target branch is unknown', async () => {
    await expect(
      resolveCreateTarget('/work', {}, { readRemote: async () => null }),
    ).rejects.toBeInstanceOf(PullRequestCommandError)
    await expect(
      resolveCreateTarget(
        '/work',
        {},
        {
          readRemote: async () => 'git@github.com:acme/repo.git',
          readHead: async () => 'HEAD',
        },
      ),
    ).rejects.toBeInstanceOf(PullRequestCommandError)
    await expect(
      resolveCreateTarget(
        '/work',
        {},
        {
          readRemote: async () => 'git@github.com:acme/repo.git',
          readHead: async () => 'feature',
          readBase: async () => null,
        },
      ),
    ).rejects.toBeInstanceOf(PullRequestCommandError)
  })
})
