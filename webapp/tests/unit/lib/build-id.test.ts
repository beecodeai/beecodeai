import { describe, expect, it } from 'vitest'
import { compareBuildIds } from '@/lib/build-id'

const CURRENT = '20260816051456-7d3f2a91b4c8'
const LATEST = '20261114095512-3c9b7e21d4a6'

describe('compareBuildIds', () => {
  it('returns older when the current build timestamp is earlier', () => {
    expect(compareBuildIds(CURRENT, LATEST)).toBe('older')
  })

  it('returns same for identical build ids', () => {
    expect(compareBuildIds(CURRENT, CURRENT)).toBe('same')
  })

  it('returns newer when the current build timestamp is later', () => {
    expect(compareBuildIds(LATEST, CURRENT)).toBe('newer')
  })

  it('returns unknown when either side is not a canonical build id', () => {
    expect(compareBuildIds('20260816051456-server', LATEST)).toBe('unknown')
    expect(compareBuildIds(CURRENT, '20261114095512-3c9b7e21d4a')).toBe('unknown')
    expect(compareBuildIds('', LATEST)).toBe('unknown')
  })

  it('returns unknown for the same second with different builds', () => {
    expect(compareBuildIds('20260816051456-aaaaaaaaaaaa', '20260816051456-bbbbbbbbbbbb')).toBe(
      'unknown',
    )
  })

  it('returns unknown for an invalid timestamp', () => {
    expect(compareBuildIds('20261316051456-7d3f2a91b4c8', LATEST)).toBe('unknown')
  })
})
