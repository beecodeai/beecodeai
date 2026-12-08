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
    DAEMON_CONTRACT_FIXTURES.filter((fixture) => fixture.method.startsWith('pullRequest/')).map(
      (fixture) => fixture.validRequest,
    ),
  ).toEqual([
    {
      sessionId: 'session_a',
      ref: {
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'a/b',
        number: 1,
        canonicalUrl: 'https://github.com/a/b/pull/1',
      },
    },
    {
      sessionId: 'session_a',
      ref: {
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'a/b',
        number: 1,
        canonicalUrl: 'https://github.com/a/b/pull/1',
      },
    },
    {
      sessionId: 'session_a',
      ref: {
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'a/b',
        number: 1,
        canonicalUrl: 'https://github.com/a/b/pull/1',
      },
    },
    {
      sessionId: 'session_a',
      ref: {
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'a/b',
        number: 1,
        canonicalUrl: 'https://github.com/a/b/pull/1',
      },
      title: 'New title',
      body: 'New body',
    },
    {
      sessionId: 'session_a',
      title: 'Add feature',
      body: 'body',
      base: 'main',
      head: 'feature',
      draft: false,
    },
    {
      sessionId: 'session_a',
      host: 'github.com',
      repositoryPath: 'a/b',
      state: 'open',
      limit: 30,
    },
  ])
})
