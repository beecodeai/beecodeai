import { lstatSync, mkdirSync, readFileSync, symlinkSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionCredentialWriter } from '../../src/session-manager/credential-writer'

const roots: string[] = []
async function root() {
  const path = await mkdtemp(join(tmpdir(), 'session-credential-'))
  roots.push(path)
  return path
}
afterEach(async () =>
  Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))),
)

const request = { session_id: 's1', task_id: 't1', agent_id: 'a1' }
const credential = {
  credential_id: 'c1',
  env_text: 'TOKEN=canary',
  files: [
    { name: 'key.pem', content_encoding: 'utf8' as const, content: 'private', size_bytes: 7 },
  ],
}

describe('SessionCredentialWriter', () => {
  it('writes only private regular files and rolls the session scope back', async () => {
    const base = await root()
    const writer = new SessionCredentialWriter(join(base, 'materialized'))
    await writer.materialize(request, credential, new AbortController().signal)
    const env = join(base, 'materialized/s1/c1/env')
    expect(readFileSync(env, 'utf8')).toBe('TOKEN=canary')
    expect(lstatSync(env).mode & 0o777).toBe(0o600)
    await writer.rollback('s1')
    expect(() => lstatSync(env)).toThrow()
  })

  it('rejects a symlink target without overwriting or disclosing its content', async () => {
    const base = await root()
    const target = join(base, 'outside')
    mkdirSync(target)
    const directory = join(base, 'materialized/s1/c1')
    mkdirSync(directory, { recursive: true })
    symlinkSync(target, join(directory, 'key.pem'))
    const writer = new SessionCredentialWriter(join(base, 'materialized'))
    await expect(
      writer.materialize(request, credential, new AbortController().signal),
    ).rejects.toThrow('Invalid credential file target')
  })

  it('rejects identifiers that could escape the session root', async () => {
    const base = await root()
    const writer = new SessionCredentialWriter(join(base, 'materialized'))
    await expect(
      writer.materialize(
        { ...request, session_id: '../escape' },
        credential,
        new AbortController().signal,
      ),
    ).rejects.toThrow('Invalid credential materialization identifier')
  })
})
