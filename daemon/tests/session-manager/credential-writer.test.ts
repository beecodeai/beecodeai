import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SessionCredentialWriter,
  type TaskAgentCredentialPaths,
} from '../../src/session-manager/credential-writer'

const roots: string[] = []
async function root() {
  const path = await mkdtemp(join(tmpdir(), 'session-credential-'))
  roots.push(path)
  return path
}
afterEach(async () =>
  Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))),
)

/** 与生产一致的目录结构：{base}/{taskId}/agents/{agentId}/credentials */
function paths(base: string): TaskAgentCredentialPaths {
  return {
    agentsDir: (taskId) => join(base, String(taskId), 'agents'),
    credentialsDir: (taskId, agentId) =>
      join(base, String(taskId), 'agents', String(agentId), 'credentials'),
  }
}

const request = { sessionId: 335153, taskId: 1013, agentId: 603396 }
const credential = {
  credentialId: 859458,
  envText: 'TOKEN=canary',
  files: [{ name: 'key.pem', contentEncoding: 'utf8' as const, content: 'private', sizeBytes: 7 }],
}

describe('SessionCredentialWriter', () => {
  it('writes private files under the Task Agent scope and cleans one credential', async () => {
    const base = await root()
    const writer = new SessionCredentialWriter(paths(base))
    await writer.materialize(request, credential, new AbortController().signal)
    const env = join(base, '1013/agents/603396/credentials/859458/credential.env')
    expect(readFileSync(env, 'utf8')).toBe('TOKEN=canary')
    expect(lstatSync(env).mode & 0o777).toBe(0o600)
    const file = join(base, '1013/agents/603396/credentials/859458/files/key.pem')
    expect(readFileSync(file, 'utf8')).toBe('private')
    expect(lstatSync(file).mode & 0o777).toBe(0o600)
    expect(lstatSync(join(base, '1013/agents/603396/credentials')).mode & 0o777).toBe(0o700)

    // 会话终态不会经过这里：只有任务关闭 / 凭证撤销才删。
    await expect(writer.cleanupCredential(1013, 859458)).resolves.toBe(1)
    expect(() => lstatSync(env)).toThrow()
    expect(() => lstatSync(file)).toThrow()
  })

  it('removes the credential copy for every Agent of the task', async () => {
    const base = await root()
    const writer = new SessionCredentialWriter(paths(base))
    await writer.materialize(request, credential, new AbortController().signal)
    await writer.materialize(
      { ...request, agentId: 603397 },
      credential,
      new AbortController().signal,
    )
    await expect(writer.cleanupCredential(1013, 859458)).resolves.toBe(2)
    expect(readdirSync(join(base, '1013/agents/603396/credentials'))).toEqual([])
    expect(readdirSync(join(base, '1013/agents/603397/credentials'))).toEqual([])
    // 其他任务的同名凭证不受影响。
    await writer.materialize({ ...request, taskId: 1014 }, credential, new AbortController().signal)
    await expect(writer.cleanupCredential(1013, 859458)).resolves.toBe(0)
    expect(readdirSync(join(base, '1014/agents/603396/credentials/859458'))).toContain(
      'credential.env',
    )
  })

  it('prunes credentials that are no longer declared for this Agent', async () => {
    const base = await root()
    const writer = new SessionCredentialWriter(paths(base))
    await writer.materialize(request, credential, new AbortController().signal)
    await writer.materialize(
      request,
      { ...credential, credentialId: 900001, envText: 'KEEP=1', files: [] },
      new AbortController().signal,
    )
    await writer.prune(request, [900001])
    expect(readdirSync(join(base, '1013/agents/603396/credentials'))).toEqual(['900001'])
  })

  it('rejects a symlink target without overwriting or disclosing its content', async () => {
    const base = await root()
    const target = join(base, 'outside')
    mkdirSync(target)
    const directory = join(base, '1013/agents/603396/credentials/859458/files')
    mkdirSync(directory, { recursive: true })
    symlinkSync(target, join(directory, 'key.pem'))
    const writer = new SessionCredentialWriter(paths(base))
    await expect(
      writer.materialize(request, credential, new AbortController().signal),
    ).rejects.toThrow('Invalid credential file target')
  })
})
