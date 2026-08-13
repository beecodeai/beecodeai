import { expect, it } from 'vitest'
import { DAEMON_EXECUTION_METHODS } from '../../src/methods.js'
import { DAEMON_CONTRACT_FIXTURES } from '../fixtures/daemon-contract.js'

it('keeps a legal and illegal standalone fixture for every Server to Daemon execution method', () => {
  expect(DAEMON_CONTRACT_FIXTURES.map((fixture) => fixture.method).sort()).toEqual(
    [...DAEMON_EXECUTION_METHODS].sort(),
  )
  for (const fixture of DAEMON_CONTRACT_FIXTURES) {
    expect(fixture.validRequest).not.toEqual(fixture.invalidRequest)
    expect(fixture.validResponse).not.toEqual(fixture.invalidResponse)
  }
  expect(
    DAEMON_CONTRACT_FIXTURES.filter((fixture) => fixture.method.startsWith('pull-request/')).map(
      (fixture) => fixture.validRequest,
    ),
  ).toEqual([
    { session_id: 'session_a', url: 'https://github.com/a/b/pull/1' },
    { session_id: 'session_a', url: 'https://github.com/a/b/pull/1' },
  ])
})
