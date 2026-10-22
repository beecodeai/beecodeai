import { describe, expect, it, vi } from 'vitest'

const getLoginEnvironment = vi.hoisted(() =>
  vi.fn(async () => ({ GITLAB_HOST: 'gl.example.test:13300' })),
)
vi.mock('../../src/services/login-shell.js', () => ({ getLoginEnvironment }))

import {
  readGitlabTokenHost,
  resolvePullRequestPlatform,
} from '../../src/services/pull-request-platform'

describe('pull request token host anchor', () => {
  it('keeps the GITLAB_HOST port and matches an SSH-port host by hostname', async () => {
    expect(readGitlabTokenHost({ GITLAB_HOST: 'gl.example.test:13300' })).toBe(
      'gl.example.test:13300',
    )
    await expect(resolvePullRequestPlatform('gl.example.test:13322', '/work')).resolves.toEqual({
      platform: 'gitlab',
      host: 'gl.example.test:13300',
    })
  })

  it('prefers GITLAB_HOST over GITLAB_URI and accepts a URI', () => {
    expect(
      readGitlabTokenHost({
        GITLAB_HOST: 'gl.example.test',
        GITLAB_URI: 'https://ignored.example.test',
      }),
    ).toBe('gl.example.test')
    expect(readGitlabTokenHost({ GITLAB_URI: 'https://gl.example.test:8443/' })).toBe(
      'gl.example.test:8443',
    )
  })

  it('falls back to the CLI login store when the host is not the token host', async () => {
    await expect(resolvePullRequestPlatform('unknown.example.test', '/work')).rejects.toMatchObject(
      { reason: 'unauthenticated' },
    )
  })
})
