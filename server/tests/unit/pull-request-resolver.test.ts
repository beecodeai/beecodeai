import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { repoIdentity, resolvePullRequestUrl } from '../../src/pull-request-contract.js'

type Ref = {
  platform: string
  host: string
  repositoryPath: string
  number: number
  canonicalUrl: string
}
type CorpusCase = { input: string; expected: Ref | null }

const corpus = JSON.parse(
  readFileSync(new URL('../fixtures/pull-request-links.corpus.json', import.meta.url), 'utf8'),
) as { cases: CorpusCase[] }

describe('pull request URL corpus', () => {
  it('covers expected references and nulls', () => {
    expect(corpus.cases.length).toBeGreaterThanOrEqual(25)
    expect(corpus.cases.some((entry) => entry.expected === null)).toBe(true)
    expect(corpus.cases.filter((entry) => entry.expected !== null).length).toBeGreaterThanOrEqual(8)
  })

  it.each(corpus.cases.map((entry) => [entry.input, entry.expected] as const))(
    'resolves %s',
    (input, expected) => {
      expect(resolvePullRequestUrl(input)).toEqual(expected)
    },
  )
})

describe('git remote repository identity', () => {
  it.each([
    ['git@github.com:guyskk/winops.git', { host: 'github.com', path: 'guyskk/winops' }],
    ['git@gitea.test:acme/repo.git', { host: 'gitea.test', path: 'acme/repo' }],
    ['ssh://git@host:2222/acme/repo.git', { host: 'host:2222', path: 'acme/repo' }],
    ['ssh://host:2222/acme/repo.git', { host: 'host:2222', path: 'acme/repo' }],
    ['https://gitea.test:8443/acme/repo.git', { host: 'gitea.test:8443', path: 'acme/repo' }],
    ['https://github.com/acme/repo', { host: 'github.com', path: 'acme/repo' }],
    ['https://github.com/acme/repo.git/', { host: 'github.com', path: 'acme/repo' }],
    ['file:///srv/repos/acme.git', null],
    ['file://gitea.test/acme/repo.git', null],
    ['/srv/repos/acme.git', null],
    ['not a url', null],
  ] as const)('resolves %s', (input, expected) => {
    expect(repoIdentity(input)).toEqual(expected)
  })
})
