import assert from 'node:assert/strict'
import test from 'node:test'
import { assertTargetRevision, resolveVerifierRevision } from '../cli/commands.mjs'

test('uses the immutable revision embedded in a controller bundle', async () => {
  const revision = '123456789abcdef0123456789abcdef012345678'
  assert.equal(
    await resolveVerifierRevision({
      environment: {},
      readBundleInfo: async () => ({ schemaVersion: 1, gitSha: revision }),
      readGitRevision: async () => assert.fail('bundle revision must not depend on Git'),
      readGitStatus: async () => assert.fail('bundle revision must not inspect the working tree'),
    }),
    revision,
  )
})

test('uses Git only for a source checkout without bundle metadata', async () => {
  const missing = new Error('missing')
  missing.code = 'ENOENT'
  const revision = 'abcdef0123456789abcdef0123456789abcdef01'
  assert.equal(
    await resolveVerifierRevision({
      environment: {},
      readBundleInfo: async () => Promise.reject(missing),
      readGitRevision: async () => revision,
      readGitStatus: async () => '',
    }),
    revision,
  )
})

test('marks a source checkout with untracked files as dirty', async () => {
  const missing = new Error('missing')
  missing.code = 'ENOENT'
  const revision = 'abcdef0123456789abcdef0123456789abcdef01'
  assert.equal(
    await resolveVerifierRevision({
      environment: {},
      readBundleInfo: async () => Promise.reject(missing),
      readGitRevision: async () => revision,
      readGitStatus: async () => '?? server/drizzle/9999_probe.sql\n',
    }),
    `${revision}-dirty`,
  )
})

test('rejects invalid explicit or bundled revisions', async () => {
  await assert.rejects(
    resolveVerifierRevision({
      environment: { BEECODEAI_VERIFIER_REVISION: 'main' },
      readBundleInfo: async () => assert.fail('must not read bundle metadata'),
      readGitRevision: async () => assert.fail('must not invoke Git'),
      readGitStatus: async () => assert.fail('must not inspect the working tree'),
    }),
    /revision is invalid/,
  )
  await assert.rejects(
    resolveVerifierRevision({
      environment: {},
      readBundleInfo: async () => ({ schemaVersion: 2, gitSha: 'bad' }),
      readGitRevision: async () => assert.fail('invalid bundle metadata must fail closed'),
      readGitStatus: async () => assert.fail('must not inspect the working tree'),
    }),
    /build-info/,
  )
})

test('rejects a formal target assembled from a different Git revision', () => {
  const revision = '123456789abcdef0123456789abcdef012345678'
  assert.doesNotThrow(() =>
    assertTargetRevision(
      { mode: 'formal-artifact', artifact: { gitSha: revision } },
      revision,
    ),
  )
  assert.throws(
    () =>
      assertTargetRevision(
        {
          mode: 'formal-artifact',
          artifact: { gitSha: 'abcdef0123456789abcdef0123456789abcdef01' },
        },
        revision,
      ),
    /different Git revisions/,
  )
})
