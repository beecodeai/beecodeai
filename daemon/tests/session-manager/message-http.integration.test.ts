import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder'
import { createRouter } from '../../src/router-setup'
import { SessionMessageWriter } from '../../src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../src/session/registry'
import { SessionManager } from '../../src/session-manager/session-manager'
import { DaemonTransport } from '../../src/transport/daemon-transport'

const dirs: string[] = []
const transports: DaemonTransport[] = []
afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.stop()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function start(resolveMessageStorePath: (sessionId: string) => Promise<string>) {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const manager = new SessionManager({
    prepare: async () => ({ close: async () => undefined, status: () => 'idle' }),
    resolveMessageStorePath,
  })
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    pkg: { version: 'test', dependencies: {} },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return (await transport.start()).port
}

async function post(port: number, body: object) {
  const response = await fetch(`http://127.0.0.1:${port}/api/daemon/session/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

describe('daemon session messages HTTP', () => {
  it('pages normalized StreamEvents by Store seq while raw rows create legal gaps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    const writer = new SessionMessageWriter('s1', storePath)
    writer.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'user_prompt',
        refSeq: null,
        content: '{}',
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'user_prompt',
          refSeq: null,
          content: '{"text":"one"}',
        },
      ],
    )
    writer.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'user_prompt',
        refSeq: null,
        content: '{}',
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'user_prompt',
          refSeq: null,
          content: '{"text":"two"}',
        },
      ],
    )
    writer.close()
    const port = await start(async () => storePath)

    const first = await post(port, { session_id: 's1', after_seq: 0, limit: 1 })
    expect(first.status).toBe(200)
    expect(first.body).toEqual({
      events: [{ sessionId: 's1', seq: 2, type: 'UserPrompt', data: { text: 'one' } }],
      next_cursor: 2,
      has_more: true,
    })
    const second = await post(port, { session_id: 's1', after_seq: 2, before_seq: 5, limit: 10 })
    expect(second.body).toEqual({
      events: [{ sessionId: 's1', seq: 4, type: 'UserPrompt', data: { text: 'two' } }],
      next_cursor: 4,
      has_more: false,
    })
  })

  it('returns MessageStoreNotFound instead of empty history when the whole Store is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-missing-'))
    dirs.push(dir)
    const port = await start(async () => join(dir, 'missing.sqlite'))
    const result = await post(port, { session_id: 's1' })
    expect(result.status).toBe(404)
    expect(result.body).toMatchObject({ code: 'MessageStoreNotFound' })
  })

  it('returns InternalError for an existing corrupt Store', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'message-http-corrupt-'))
    dirs.push(dir)
    const storePath = join(dir, 's1.sqlite')
    await writeFile(storePath, 'not sqlite')
    const port = await start(async () => storePath)
    const result = await post(port, { session_id: 's1' })
    expect(result.status).toBe(500)
    expect(result.body).toMatchObject({ code: 'InternalError' })
  })
})
