import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { resolvePullRequestUrl } from '../../src/pull-request-contract.js'

type Ref = {
  platform: string
  host: string
  repositoryPath: string
  number: number
  canonicalUrl: string
}
type CorpusCase = { input: string; expected: Ref | null }

const corpus = JSON.parse(
  readFileSync(
    new URL('../../../fixtures/pull-request-links.corpus.json', import.meta.url),
    'utf8',
  ),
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
