import { describe, expect, it } from 'vitest'
import { selectCredentialIdsToRefresh } from '../../src/services/delivery-refresh'

describe('selectCredentialIdsToRefresh', () => {
  it('selects new credential ids mentioned by human events, deduplicated in order', () => {
    expect(
      selectCredentialIdsToRefresh({
        events: [
          { authorType: 'human', content: '[a](mention://credential/14)' },
          {
            authorType: 'human',
            content: '[b](mention://credential/15) [a](mention://credential/14)',
          },
        ],
        knownCredentialIds: new Set(),
        checkedCredentialIds: new Set(),
      }),
    ).toEqual([14, 15])
  })

  it('ignores Agent-authored mentions', () => {
    expect(
      selectCredentialIdsToRefresh({
        events: [{ authorType: 'agent', content: '[a](mention://credential/14)' }],
        knownCredentialIds: new Set(),
        checkedCredentialIds: new Set(),
      }),
    ).toEqual([])
  })

  it('skips ids already in the catalog or already checked', () => {
    expect(
      selectCredentialIdsToRefresh({
        events: [
          {
            authorType: 'human',
            content:
              '[a](mention://credential/14) [b](mention://credential/15) [c](mention://credential/16)',
          },
        ],
        knownCredentialIds: new Set([14]),
        checkedCredentialIds: new Set([15]),
      }),
    ).toEqual([16])
  })

  it('ignores events without string content', () => {
    expect(
      selectCredentialIdsToRefresh({
        events: [{ authorType: 'human' }, { authorType: 'system', content: 'x' }],
        knownCredentialIds: new Set(),
        checkedCredentialIds: new Set(),
      }),
    ).toEqual([])
  })
})
