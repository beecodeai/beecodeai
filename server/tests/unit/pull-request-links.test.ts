import { describe, expect, it } from 'vitest'
import {
  extractPullRequestLinks,
  resolvePullRequestUrl,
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

  it('resolves a canonical Gitee pull request and removes transient URL parts', () => {
    expect(
      resolvePullRequestUrl('https://gitee.com/beecodeai/example-web/pulls/17/?tab=files#top'),
    ).toEqual({
      platform: 'gitee',
      host: 'gitee.com',
      repository_path: 'beecodeai/example-web',
      number: 17,
      canonical_url: 'https://gitee.com/beecodeai/example-web/pulls/17',
    })
  })

  it('extracts only explicit Markdown PR/MR links while excluding bare URLs and code', () => {
    expect(
      extractPullRequestLinks(`
[GitHub](https://github.com/acme/mobile/pull/128?tab=checks)

https://github.com/acme/mobile/pull/129

<https://github.com/acme/mobile/pull/131>

\`[not a link](https://github.com/acme/mobile/pull/130)\`

[GitLab](https://gitlab.example.test/group/api/-/merge_requests/42)
[Gitee](https://gitee.com/beecodeai/example-web/pulls/17)
`),
    ).toEqual([
      {
        href: 'https://github.com/acme/mobile/pull/128?tab=checks',
        canonical_url: 'https://github.com/acme/mobile/pull/128',
        platform: 'github',
        host: 'github.com',
        repository_path: 'acme/mobile',
        number: 128,
      },
      {
        href: 'https://gitlab.example.test/group/api/-/merge_requests/42',
        canonical_url: 'https://gitlab.example.test/group/api/-/merge_requests/42',
        platform: 'gitlab',
        host: 'gitlab.example.test',
        repository_path: 'group/api',
        number: 42,
      },
      {
        href: 'https://gitee.com/beecodeai/example-web/pulls/17',
        canonical_url: 'https://gitee.com/beecodeai/example-web/pulls/17',
        platform: 'gitee',
        host: 'gitee.com',
        repository_path: 'beecodeai/example-web',
        number: 17,
      },
    ])
  })

  it('does not recognize ordinary or malformed links', () => {
    expect(resolvePullRequestUrl('https://example.com/acme/mobile/pull/128')).toBeNull()
    expect(resolvePullRequestUrl('https://github.com/acme/mobile/pull/0')).toBeNull()
    expect(resolvePullRequestUrl('https://github.com/acme/mobile/-/merge_requests/42')).toBeNull()
    expect(resolvePullRequestUrl('https://not-gitee.example/beecodeai/example-web/pulls/17')).toBeNull()
    expect(resolvePullRequestUrl('https://gitee.com/beecodeai/example-web/pull/17')).toBeNull()
    expect(resolvePullRequestUrl('https://gitee.com/beecodeai/example-web/pulls/-1')).toBeNull()
    expect(resolvePullRequestUrl('https://gitee.com/beecodeai/nested/example-web/pulls/17')).toBeNull()
    expect(resolvePullRequestUrl('file:///tmp/pull/128')).toBeNull()
  })
})
