import { describe, expect, it } from 'vitest'
import {
  extractPullRequestLinks,
  PullRequestLinkResolver,
  resolvePullRequestUrl,
  SuccessfulHostAvailabilityCache,
} from '../../src/services/pull-request-links.js'

describe('pull request link resolution', () => {
  it('resolves a GitHub PR Markdown link to its display fields', () => {
    expect(resolvePullRequestUrl('https://github.com/acme/mobile/pull/128?tab=checks#top')).toEqual(
      {
        platform: 'github',
        host: 'github.com',
        repository_path: 'acme/mobile',
        number: 128,
        canonical_url: 'https://github.com/acme/mobile/pull/128',
      },
    )
  })

  it('resolves a self-managed GitLab merge request with nested groups', () => {
    expect(
      resolvePullRequestUrl('https://gitlab.example.test/group/subgroup/api/-/merge_requests/42/'),
    ).toEqual({
      platform: 'gitlab',
      host: 'gitlab.example.test',
      repository_path: 'group/subgroup/api',
      number: 42,
      canonical_url: 'https://gitlab.example.test/group/subgroup/api/-/merge_requests/42',
    })
  })

  it('extracts Markdown and bare PR/MR links while excluding code, preserving their original href order', () => {
    expect(
      extractPullRequestLinks(`
[GitHub](https://github.com/acme/mobile/pull/128?tab=checks)

https://github.com/acme/mobile/pull/129

\`[not a link](https://github.com/acme/mobile/pull/130)\`

[GitLab](https://gitlab.example.test/group/api/-/merge_requests/42)
`),
    ).toEqual([
      {
        href: 'https://github.com/acme/mobile/pull/128?tab=checks',
        platform: 'github',
        host: 'github.com',
        repository_path: 'acme/mobile',
        number: 128,
      },
      {
        href: 'https://github.com/acme/mobile/pull/129',
        platform: 'github',
        host: 'github.com',
        repository_path: 'acme/mobile',
        number: 129,
      },
      {
        href: 'https://gitlab.example.test/group/api/-/merge_requests/42',
        platform: 'gitlab',
        host: 'gitlab.example.test',
        repository_path: 'group/api',
        number: 42,
      },
    ])
  })

  it('does not recognize ordinary or malformed links', () => {
    expect(resolvePullRequestUrl('https://example.com/acme/mobile/pull/128')).toBeNull()
    expect(resolvePullRequestUrl('https://github.com/acme/mobile/pull/0')).toBeNull()
    expect(resolvePullRequestUrl('https://github.com/acme/mobile/-/merge_requests/42')).toBeNull()
    expect(resolvePullRequestUrl('file:///tmp/pull/128')).toBeNull()
  })

  it('keeps only links whose platform host is currently available', async () => {
    const checked: string[] = []
    const resolver = new PullRequestLinkResolver((platform, host) => {
      checked.push(`${platform}:${host}`)
      return Promise.resolve(host === 'github.com')
    })

    expect(
      await resolver.extract(`
[GitHub](https://github.com/acme/mobile/pull/128)
[GitLab](https://gitlab.example.test/group/api/-/merge_requests/42)
`),
    ).toEqual([
      {
        href: 'https://github.com/acme/mobile/pull/128',
        platform: 'github',
        host: 'github.com',
        repository_path: 'acme/mobile',
        number: 128,
      },
    ])
    expect(checked).toEqual(['github:github.com', 'gitlab:gitlab.example.test'])
  })

  it('caches successful host checks but retries failed checks', async () => {
    let now = 1_000
    const checked: string[] = []
    const cache = new SuccessfulHostAvailabilityCache(
      (platform, host) => {
        checked.push(`${platform}:${host}`)
        return Promise.resolve(host === 'github.com')
      },
      () => now,
    )

    expect(await cache.isAvailable('github', 'github.com')).toBe(true)
    expect(await cache.isAvailable('github', 'github.com')).toBe(true)
    expect(await cache.isAvailable('gitlab', 'gitlab.example.test')).toBe(false)
    expect(await cache.isAvailable('gitlab', 'gitlab.example.test')).toBe(false)
    expect(checked).toEqual([
      'github:github.com',
      'gitlab:gitlab.example.test',
      'gitlab:gitlab.example.test',
    ])

    now += 60_000
    expect(await cache.isAvailable('github', 'github.com')).toBe(true)
    expect(checked).toEqual([
      'github:github.com',
      'gitlab:gitlab.example.test',
      'gitlab:gitlab.example.test',
      'github:github.com',
    ])
  })
})
