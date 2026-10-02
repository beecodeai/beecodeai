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

const request = { sessionId: 335153, taskId: 1013, agentId: 603396 }
const credential = {
  credentialId: 859458,
  envText: 'TOKEN=canary',
  files: [{ name: 'key.pem', contentEncoding: 'utf8' as const, content: 'private', sizeBytes: 7 }],
}

describe('SessionCredentialWriter', () => {
  it('writes only private regular files and rolls the session scope back', async () => {
    const base = await root()
    const writer = new SessionCredentialWriter(join(base, 'materialized'))
    await writer.materialize(request, credential, new AbortController().signal)
    const env = join(base, 'materialized/335153/859458/credential.env')
    expect(readFileSync(env, 'utf8')).toBe('TOKEN=canary')
    expect(lstatSync(env).mode & 0o777).toBe(0o600)
    const file = join(base, 'materialized/335153/859458/files/key.pem')
    expect(readFileSync(file, 'utf8')).toBe('private')
    expect(lstatSync(file).mode & 0o777).toBe(0o600)
    await writer.rollback(335153)
    expect(() => lstatSync(env)).toThrow()
    expect(() => lstatSync(file)).toThrow()
  })

  it('rejects a symlink target without overwriting or disclosing its content', async () => {
    const base = await root()
    const target = join(base, 'outside')
    mkdirSync(target)
    const directory = join(base, 'materialized/335153/859458/files')
    mkdirSync(directory, { recursive: true })
    symlinkSync(target, join(directory, 'key.pem'))
    const writer = new SessionCredentialWriter(join(base, 'materialized'))
    await expect(
      writer.materialize(request, credential, new AbortController().signal),
    ).rejects.toThrow('Invalid credential file target')
  })
})
